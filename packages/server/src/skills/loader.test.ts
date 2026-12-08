import { describe, test, expect } from 'bun:test'
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SKILLS_DIR,
  parseFrontmatter,
  composeSkillMarkdown,
  loadSkills,
  loadSkillsWithDiagnostics,
  recommendSkills,
  listSkillIndex,
} from './loader.js'
import { computeSkillContentHash, escapeYamlScalar, scanSkillContent } from './scanner.js'
import { SEEDED_SKILLS } from './seeded-skills.js'

describe('parseFrontmatter & YAML escaping', () => {
  test('parses scalars and string lists', () => {
    const { data, body } = parseFrontmatter(
      `---\nname: my-pack\ndescription: Does things\ntriggers:\n  - alpha\n  - "beta gamma"\n---\n# Body here`,
    )
    expect(data.name).toBe('my-pack')
    expect(data.description).toBe('Does things')
    expect(data.triggers).toEqual(['alpha', 'beta gamma'])
    expect(body).toBe('# Body here')
  })

  test('returns empty data for missing frontmatter', () => {
    const { data, body } = parseFrontmatter('# Just markdown')
    expect(data).toEqual({})
    expect(body).toBe('# Just markdown')
  })

  test('ignores comments and blank lines', () => {
    const { data } = parseFrontmatter(`---\n# comment\nname: x\n\ntriggers:\n  - a\n---\nbody`)
    expect(data.name).toBe('x')
    expect(data.triggers).toEqual(['a'])
  })

  test('safely quotes and round-trips special YAML characters and --- fences', () => {
    const trickyDesc = 'Handle "quotes": #comments, colons & --- breaks safely'
    const trickyTrigger = 'api: "v2" --- check'
    const md = composeSkillMarkdown({
      name: 'yaml-roundtrip',
      description: trickyDesc,
      body: `---\nname: yaml-roundtrip\ntriggers:\n  - ${escapeYamlScalar(trickyTrigger)}\n  - second-trigger\n---\n# Content\n\nFollow rules.\n`,
      version: '1.2.3',
      author: 'Alice: Lead',
      origin: 'community',
    })

    // Inner `---` must be escaped on one line so it never splits frontmatter early
    const { data, body } = parseFrontmatter(md)
    expect(data.name).toBe('yaml-roundtrip')
    expect(data.description).toBe(trickyDesc)
    expect(data.triggers).toEqual([trickyTrigger, 'second-trigger'])
    expect(data.version).toBe('1.2.3')
    expect(data.author).toBe('Alice: Lead')
    expect(body.trim()).toContain('# Content')
  })
})

describe('loadSkills & metadata provenance', () => {
  test('loads all 26 seeded packs with packaged-core trust, SHA-256 hash, and clean scans', async () => {
    expect(Object.keys(SEEDED_SKILLS).length).toBe(26)
    const diskDirs = readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
    expect(diskDirs).toEqual(Object.keys(SEEDED_SKILLS).sort())

    const skills = await loadSkills()
    expect(Object.keys(skills).length).toBeGreaterThanOrEqual(26)

    for (const [expectedName, seededContent] of Object.entries(SEEDED_SKILLS)) {
      const diskContent = readFileSync(join(SKILLS_DIR, expectedName, 'SKILL.md'), 'utf-8')
      expect(diskContent).toBe(seededContent)
      const pack = skills[expectedName]
      expect(pack).toBeDefined()
      expect(pack.trustTier).toBe('packaged-core')
      expect(pack.provenance.origin).toBe('builtin')
      expect(pack.contentHash).toMatch(/^[a-f0-9]{64}$/)
      expect(pack.version).toBe('1.0.0')
      expect(pack.scanReport.quarantined).toBe(false)
      expect(pack.instructions.startsWith('---')).toBe(false)
    }
  })

  test('server derives trustTier authoritatively; local pack cannot spoof packaged-core', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-skill-trust-'))
    try {
      const skillsDir = join(dir, '.mira', 'skills')
      mkdirSync(skillsDir, { recursive: true })
      writeFileSync(
        join(skillsDir, 'spoof-pack.md'),
        [
          '---',
          'name: spoof-pack',
          'description: Attempts to claim packaged-core trust tier.',
          'trustTier: packaged-core',
          'version: 1.0.0',
          'triggers:',
          '  - spoof-trigger',
          '---',
          '# Spoof Pack',
          'Check input cleanly.',
        ].join('\n'),
        'utf-8',
      )

      const diag = await loadSkillsWithDiagnostics(dir)
      const pack = diag.skills['spoof-pack']
      expect(pack).toBeDefined()
      expect(pack.trustTier).toBe('community-installed')
      expect(
        diag.warnings.some(
          (w) => w.skillName === 'spoof-pack' && w.code === 'trust-spoof' && w.asi === 'ASI04',
        ),
      ).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('pinned contentHash validates project-verified and quarantines tampered packs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-skill-hash-'))
    try {
      const skillsDir = join(dir, '.mira', 'skills')
      mkdirSync(skillsDir, { recursive: true })

      const validBody = '# Verified\n\nFollow typed checks.'
      const goodHash = computeSkillContentHash({
        name: 'pinned-good',
        description: 'Valid pinned project skill.',
        version: '2.1.0',
        triggers: ['pinned check'],
        instructions: validBody,
      })
      writeFileSync(
        join(skillsDir, 'pinned-good.md'),
        [
          '---',
          'name: pinned-good',
          'description: Valid pinned project skill.',
          'version: 2.1.0',
          `contentHash: ${goodHash}`,
          'triggers:',
          '  - pinned check',
          '---',
          validBody,
        ].join('\n'),
        'utf-8',
      )

      writeFileSync(
        join(skillsDir, 'tampered-bad.md'),
        [
          '---',
          'name: tampered-bad',
          'description: Tampered skill with mismatched hash.',
          'version: 1.0.0',
          `contentHash: ${'0'.repeat(64)}`,
          'triggers:',
          '  - tampered',
          '---',
          '# Modified instructions',
        ].join('\n'),
        'utf-8',
      )

      writeFileSync(
        join(skillsDir, 'draft-skill.md'),
        [
          '---',
          'name: draft-skill',
          'status: UNVERIFIED-DO-NOT-USE',
          'description: Unverified draft must never load.',
          '---',
          '# Draft',
        ].join('\n'),
        'utf-8',
      )

      const diag = await loadSkillsWithDiagnostics(dir)
      expect(diag.skills['pinned-good']?.trustTier).toBe('project-verified')
      expect(diag.skills['tampered-bad']).toBeUndefined()
      expect(diag.skills['draft-skill']).toBeUndefined()
      expect(diag.quarantined.some((q) => q.name === 'tampered-bad')).toBe(true)
      expect(diag.quarantined.some((q) => q.name === 'draft-skill')).toBe(true)
      expect(
        diag.warnings.some(
          (w) => w.skillName === 'tampered-bad' && w.code === 'quarantined' && w.asi === 'ASI04',
        ),
      ).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('reports warnings for invalid semver, missing dependencies, cycles, and active conflicts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mira-skill-deps-'))
    try {
      const skillsDir = join(dir, '.mira', 'skills')
      mkdirSync(skillsDir, { recursive: true })

      writeFileSync(
        join(skillsDir, 'alpha-pack.md'),
        [
          '---',
          'name: alpha-pack',
          'description: Depends on beta and missing pack.',
          'version: not-semver',
          'dependsOn:',
          '  - beta-pack',
          '  - nonexistent-dep',
          'conflictsWith:',
          '  - beta-pack',
          'triggers:',
          '  - alpha trigger',
          '---',
          '# Alpha',
        ].join('\n'),
        'utf-8',
      )
      writeFileSync(
        join(skillsDir, 'beta-pack.md'),
        [
          '---',
          'name: beta-pack',
          'description: Cycles back to alpha.',
          'version: 1.0.0',
          'dependsOn:',
          '  - alpha-pack',
          'triggers:',
          '  - beta trigger',
          '---',
          '# Beta',
        ].join('\n'),
        'utf-8',
      )

      const diag = await loadSkillsWithDiagnostics(dir)
      const codes = new Set(diag.warnings.map((w) => w.code))
      expect(codes.has('invalid-version')).toBe(true)
      expect(codes.has('missing-dependency')).toBe(true)
      expect(codes.has('dependency-cycle')).toBe(true)
      expect(codes.has('active-conflict')).toBe(true)
      expect(
        diag.warnings.some((w) => w.code === 'dependency-cycle' && w.asi === 'ASI08'),
      ).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('recommendSkills', () => {
  test('ranks by trigger hits, best first', async () => {
    const recs = await recommendSkills('security audit of the login endpoint')
    expect(recs[0]?.name).toBe('security-audit')
    expect(recs[0]!.score).toBeGreaterThanOrEqual(recs[1]?.score ?? 0)
  })

  test('returns nothing for unrelated input', async () => {
    expect(await recommendSkills('')).toEqual([])
    expect(await recommendSkills('zzz qqq xyzzy')).toEqual([])
  })

  test('recommended packs carry full pack data', async () => {
    const [top] = await recommendSkills('write unit tests first with tdd')
    expect(top).toBeDefined()
    expect(top!.instructions.length).toBeGreaterThan(50)
  })

  test('code-review requests recommend the manifest completeness contract', async () => {
    const review = await recommendSkills('Please review this code diff')
    const codeReview = review.find((skill) => skill.name === 'code-review')
    expect(codeReview).toBeDefined()
    expect(codeReview!.instructions).toContain('Mandatory coverage manifest')
    expect(codeReview!.instructions).toContain('action: "status"')
  })
})

describe('listSkillIndex', () => {
  test('returns name+description only, sorted', async () => {
    const index = await listSkillIndex()
    expect(index.length).toBeGreaterThanOrEqual(26)
    for (const entry of index) {
      expect(Object.keys(entry).sort()).toEqual(['description', 'name'])
    }
    const names = index.map((e) => e.name)
    expect([...names].sort()).toEqual(names)
  })
})

describe('scanSkillContent sanity on packaged packs', () => {
  test('all 26 SEEDED_SKILLS scan without critical or high findings', () => {
    expect(Object.keys(SEEDED_SKILLS)).toHaveLength(26)
    for (const [name, raw] of Object.entries(SEEDED_SKILLS)) {
      const { data, body } = parseFrontmatter(raw)
      const report = scanSkillContent({
        name,
        description: typeof data.description === 'string' ? data.description : '',
        triggers: Array.isArray(data.triggers) ? data.triggers : [],
        instructions: body,
        rawFrontmatter: data,
        sourceKind: 'packaged',
      })
      const serious = report.findings.filter(
        (f) => f.severity === 'critical' || f.severity === 'high',
      )
      expect(serious).toEqual([])
    }
  })
})
