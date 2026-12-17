/**
 * Offline task-level check of the tool_search RETRIEVAL step.
 *
 * MEASURED: for natural-language task phrasings, does `rankTools` put the tool that task
 * needs in the top-k results (recall@1, recall@5, MRR)? Deterministic, no model, no network.
 *
 * NOT measured: whether a real model writes good search queries, completes tasks end to end,
 * or saves wall-clock/cost. The corpus (realistic names/descriptions of common MCP tools) and
 * the task phrasings are hand-written, so the numbers are a regression signal for the
 * ranker, not a claim about production accuracy. run_workflow has no offline task metric
 * here: it needs a container and a model (safety is covered by workflow-container CI).
 */
import { rankTools, type SearchableTool } from '../tools/tool-search.js'

const T = (name: string, description: string): SearchableTool => ({ name, description })

export const CORPUS: SearchableTool[] = [
  T('mcp__github__create_issue', 'Open a new issue in a GitHub repository with title and body.'),
  T('mcp__github__list_pull_requests', 'List pull requests of a repository, filter by state.'),
  T('mcp__github__merge_pull_request', 'Merge an approved pull request into its base branch.'),
  T('mcp__github__get_file_contents', 'Read a file or directory from a repository at a ref.'),
  T('mcp__github__search_code', 'Search source code across repositories.'),
  T('mcp__slack__post_message', 'Send a message to a Slack channel or thread.'),
  T('mcp__slack__list_channels', 'List the channels in the workspace.'),
  T('mcp__slack__search_messages', 'Find past Slack messages matching a text query.'),
  T('mcp__jira__create_ticket', 'Create a Jira ticket with summary, priority and assignee.'),
  T('mcp__jira__transition_ticket', 'Move a Jira ticket to another workflow status such as done.'),
  T('mcp__jira__search_tickets', 'Search Jira tickets using a JQL query.'),
  T('mcp__postgres__run_query', 'Execute a read-only SQL query against the database.'),
  T('mcp__postgres__list_tables', 'List tables and columns in the database schema.'),
  T('mcp__gdrive__search_files', 'Search Google Drive documents by name or content.'),
  T('mcp__gdrive__read_document', 'Read the text of a Google Docs document.'),
  T('mcp__calendar__create_event', 'Schedule a meeting on the calendar with attendees.'),
  T('mcp__calendar__list_events', 'List upcoming calendar events in a date range.'),
  T('mcp__gmail__send_email', 'Send an email message to recipients.'),
  T('mcp__gmail__search_inbox', 'Search the mailbox for emails matching a query.'),
  T('mcp__sentry__list_errors', 'List recent application errors and crashes with stack traces.'),
  T('mcp__sentry__resolve_error', 'Mark an application error as resolved.'),
  T('mcp__stripe__list_payments', 'List recent customer payments and charges.'),
  T('mcp__stripe__refund_payment', 'Refund a customer charge fully or partially.'),
  T('mcp__figma__get_frame', 'Fetch a design frame from a Figma file as image or specs.'),
  T('mcp__notion__create_page', 'Create a new page in a Notion workspace.'),
  T('mcp__notion__query_database', 'Query rows from a Notion database.'),
  T('mcp__s3__upload_object', 'Upload a file to a cloud storage bucket.'),
  T('mcp__s3__list_objects', 'List objects stored in a cloud storage bucket.'),
  T('mcp__docker__list_containers', 'List running containers on the host.'),
  T('mcp__docker__container_logs', 'Fetch recent log output of a container.'),
  T('mcp__k8s__get_pods', 'List Kubernetes pods and their status in a namespace.'),
  T('mcp__k8s__scale_deployment', 'Change the replica count of a Kubernetes deployment.'),
  T('mcp__datadog__query_metrics', 'Query time series metrics such as CPU or latency.'),
  T('mcp__pagerduty__list_incidents', 'List open on-call incidents.'),
  T('mcp__linear__create_task', 'Create a Linear task in a team backlog.'),
  T('mcp__twilio__send_sms', 'Send a text message to a phone number.'),
  T('mcp__weather__forecast', 'Get the weather forecast for a city.'),
  T('mcp__translate__translate_text', 'Translate text into another language.'),
  T('mcp__maps__geocode', 'Convert a street address into coordinates.'),
  T('mcp__crm__find_contact', 'Look up a customer contact record by name or email.'),
]

export interface RetrievalTask {
  /** what an agent would plausibly type into tool_search for this job */
  query: string
  /** the tool that job needs */
  expect: string
}

export const TASKS: RetrievalTask[] = [
  { query: 'open a bug report in the repo', expect: 'mcp__github__create_issue' },
  { query: 'see which pull requests are waiting', expect: 'mcp__github__list_pull_requests' },
  { query: 'merge the approved PR', expect: 'mcp__github__merge_pull_request' },
  { query: 'read a file from the repository', expect: 'mcp__github__get_file_contents' },
  { query: 'tell the team in slack that deploy finished', expect: 'mcp__slack__post_message' },
  {
    query: 'what did we discuss earlier in slack about outage',
    expect: 'mcp__slack__search_messages',
  },
  { query: 'file a ticket for the login bug', expect: 'mcp__jira__create_ticket' },
  { query: 'mark the ticket as done', expect: 'mcp__jira__transition_ticket' },
  { query: 'run a sql query on the database', expect: 'mcp__postgres__run_query' },
  { query: 'what tables exist in the schema', expect: 'mcp__postgres__list_tables' },
  { query: 'find the design doc in drive', expect: 'mcp__gdrive__search_files' },
  { query: 'book a meeting with attendees', expect: 'mcp__calendar__create_event' },
  { query: 'what is on my calendar next week', expect: 'mcp__calendar__list_events' },
  { query: 'email the customer a summary', expect: 'mcp__gmail__send_email' },
  { query: 'why is the app crashing in production', expect: 'mcp__sentry__list_errors' },
  { query: 'give the customer their money back', expect: 'mcp__stripe__refund_payment' },
  { query: 'show recent charges', expect: 'mcp__stripe__list_payments' },
  { query: 'grab the design frame from figma', expect: 'mcp__figma__get_frame' },
  { query: 'add a page to notion', expect: 'mcp__notion__create_page' },
  { query: 'upload the build artifact to the bucket', expect: 'mcp__s3__upload_object' },
  { query: 'why is my container failing, show its logs', expect: 'mcp__docker__container_logs' },
  { query: 'which pods are unhealthy in the namespace', expect: 'mcp__k8s__get_pods' },
  { query: 'add more replicas to the deployment', expect: 'mcp__k8s__scale_deployment' },
  { query: 'check cpu and latency over the last hour', expect: 'mcp__datadog__query_metrics' },
  { query: 'is anyone paged right now, open incidents', expect: 'mcp__pagerduty__list_incidents' },
  { query: 'text the on-call engineer on their phone', expect: 'mcp__twilio__send_sms' },
  { query: 'will it rain in Lagos tomorrow', expect: 'mcp__weather__forecast' },
  { query: 'translate this paragraph to French', expect: 'mcp__translate__translate_text' },
  { query: 'turn this address into latitude longitude', expect: 'mcp__maps__geocode' },
  { query: 'look up the customer by email', expect: 'mcp__crm__find_contact' },
]

export interface RetrievalReport {
  tasks: number
  corpusSize: number
  recallAt1: number
  recallAt5: number
  mrr: number
  misses: Array<{ query: string; expect: string; got: string[] }>
}

export function measureRetrieval(
  tasks: RetrievalTask[] = TASKS,
  corpus: SearchableTool[] = CORPUS,
  k = 5,
): RetrievalReport {
  let r1 = 0
  let rk = 0
  let rr = 0
  const misses: RetrievalReport['misses'] = []
  for (const t of tasks) {
    const got = rankTools(corpus, t.query, k).map((x) => x.name)
    const idx = got.indexOf(t.expect)
    if (idx === 0) r1++
    if (idx >= 0) {
      rk++
      rr += 1 / (idx + 1)
    } else misses.push({ query: t.query, expect: t.expect, got })
  }
  const n = tasks.length
  const f = (x: number) => Math.round((x / n) * 1000) / 1000
  return {
    tasks: n,
    corpusSize: corpus.length,
    recallAt1: f(r1),
    recallAt5: f(rk),
    mrr: f(rr),
    misses,
  }
}

export function formatRetrieval(r: RetrievalReport): string {
  const lines = [
    `tool_search retrieval (offline, hand-written corpus of ${r.corpusSize} tools, ${r.tasks} task phrasings)`,
    `  recall@1 ${r.recallAt1}   recall@5 ${r.recallAt5}   MRR ${r.mrr}`,
  ]
  for (const m of r.misses)
    lines.push(`  MISS "${m.query}" -> wanted ${m.expect}; got [${m.got.join(', ') || 'nothing'}]`)
  lines.push(
    'NOT measured: real-model query quality, end-to-end task success, latency or cost; run_workflow has no offline task metric.',
  )
  return lines.join('\n')
}
