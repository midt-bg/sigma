import type { CompanyTieEdge, CompanyTieNetwork, CompanyTieNode } from '@sigma/api-contract';

// The tie network laid out for drawing — boxes and routed edges, positioned on the server
// (tie-layout.server.ts) so the layout engine never reaches the browser. Plain data: it travels in the
// loader payload and TieGraph only draws it.

export interface TieLayoutNode {
  id: string;
  kind: CompanyTieNode['kind'];
  /** The full name — for the accessible label and the tooltip. */
  name: string;
  /** The name as drawn in the box: whole when it fits the widest box, else cut with an ellipsis. */
  label: string;
  href: string;
  valueEur: number | null;
  center: boolean;
  /** Box centre and size, in the layout's own units. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TieLayoutEdge extends CompanyTieEdge {
  /** The routed line, from `from` to `to` in the tie's own direction (so an arrow sits at `to`). */
  points: { x: number; y: number }[];
  /** What the edge says — the kind of tie, or the roles — its centre point and the width reserved for it. */
  label: { text: string; x: number; y: number; width: number };
}

export interface TieLayout {
  width: number;
  height: number;
  centerName: string;
  nodes: TieLayoutNode[];
  edges: TieLayoutEdge[];
}

/** The network with the profile's own total at its centre when the ties found none stored for it, so the drawing
 *  and the page around it name one sum. */
export function withCenterValue(ties: CompanyTieNetwork, valueEur: number): CompanyTieNetwork {
  if (!ties.center || ties.center.valueEur != null) return ties;
  const center = { ...ties.center, valueEur };
  return { ...ties, center, nodes: ties.nodes.map((n) => (n.id === center.id ? center : n)) };
}

/** Whether the network has the money layer: a contract with a value, so a page in the money network too. */
export const hasMoneyTies = (ties: CompanyTieNetwork): boolean =>
  ties.edges.some((e) => e.kind === 'money');

/** A graph node's page: `/authorities/:slug` | `/companies/:slug` | `/persons/:slug`. */
export function nodeHref(n: { kind: CompanyTieNode['kind']; slug: string }): string {
  if (n.kind === 'authority') return `/authorities/${n.slug}`;
  if (n.kind === 'person') return `/persons/${n.slug}`;
  return `/companies/${n.slug}`;
}
