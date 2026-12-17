/** Usage: bun scripts/bench-tool-search.ts */
import { formatRetrieval, measureRetrieval } from '../src/eval/tool-search-retrieval'
console.log(formatRetrieval(measureRetrieval()))
