/**
 * Generated for WP-3001: Verify all 6 DBOS agents end-to-end and open repository PR
 */
export const REQUIRED_FACTORY_AGENTS = [
  'architect-prime',
  'codecraft',
  'gatekeeper',
  'secops-vanguard',
  'docuforge',
  'sentrywatch',
] as const;

export type FactoryAgentId = (typeof REQUIRED_FACTORY_AGENTS)[number];

export interface FleetVerificationSummary {
  workpackId: string;
  checkedAgents: readonly FactoryAgentId[];
  allAgentsCovered: boolean;
}

export function verifyAgentFleetSmoke(
  observedAgents: readonly string[],
  workpackId = 'WP-3001',
): FleetVerificationSummary {
  const observed = new Set(observedAgents);
  const checkedAgents = REQUIRED_FACTORY_AGENTS.filter((id) => observed.has(id));
  return {
    workpackId,
    checkedAgents,
    allAgentsCovered: checkedAgents.length === REQUIRED_FACTORY_AGENTS.length,
  };
}
