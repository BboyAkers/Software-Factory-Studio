import { z } from 'zod';
import { searchChoice, searchText } from '../../app/search';

/** Path below `/p/$project`. Optional params open a drawer or focus an item. */
export const path = 'mission/{-$wpId}/{-$runId}';

/** Every field has a fallback, so a hand-edited URL never breaks the page. */
export const SearchSchema = z.object({
  /** Limits the stepper and the list to one Epic. */
  epic: searchText(),
  /** Opens the DBOS workflow inspector drawer for this workflow ID. */
  wf: searchText(),
  kind: searchChoice(['all', 'workpack', 'epic', 'agent-run', 'intake'] as const, 'all'),
  status: searchChoice(['all', 'active', 'SUCCESS', 'ERROR', 'CANCELLED'] as const, 'all'),
  queue: searchText(),
});

export type Search = z.infer<typeof SearchSchema>;
