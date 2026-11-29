import type { ProvenanceReport, ClaimEvidence, ClaimStatus } from '../types';

/**
 * Derive a claim's effective status, falling back cleanly for legacy saved
 * conversations created before epistemic provenance fields existed.
 */
export function resolveClaimStatus(claim: ClaimEvidence): ClaimStatus {
  const raw = claim.status as string | undefined;
  if (raw === 'verified') return 'certified';
  if (raw === 'marked') return 'inferred';
  if (
    raw === 'certified' ||
    raw === 'inferred' ||
    raw === 'unverified' ||
    raw === 'premise-failed' ||
    raw === 'rejected'
  ) {
    return raw;
  }
  if (claim.keyValid && claim.excerptVerified) return 'certified';
  if (claim.keyValid) return 'unverified';
  return 'rejected';
}

export function resolveClaimId(claim: ClaimEvidence, index: number): string {
  return claim.id || `C${index + 1}`;
}

/**
 * Replace [C1], [C1, C2], and [ev-XXXXXX] inline markers with color-coded
 * superscript badges reflecting each claim's epistemic status and kind.
 */
export function renderCitationLinks(content: string, report: ProvenanceReport): string {
  // Index claims by ID (e.g. "C1")
  const idToClaim = new Map<string, { claim: ClaimEvidence; index: number }>();
  // Index claims by evidence key (legacy [ev-XXXXXX] support)
  const keyToClaims = new Map<string, number[]>();

  report.claims.forEach((c, i) => {
    const id = resolveClaimId(c, i);
    idToClaim.set(id, { claim: c, index: i });
    if (c.evidenceKey) {
      const list = keyToClaims.get(c.evidenceKey) || [];
      list.push(i);
      keyToClaims.set(c.evidenceKey, list);
    }
  });

  // 1. Replace [C1] or [C1, C2] claim-ID citations (skip markdown links `[C1](...)`)
  let rendered = content.replace(
    /\[(C\d+(?:\s*,\s*C\d+)*)\](?!\()/g,
    (match, group: string) => {
      const ids = group.split(',').map(s => s.trim());
      // Only rewrite if at least one referenced ID exists in the report
      if (!ids.some(id => idToClaim.has(id))) return match;

      return ids
        .map(id => {
          const hit = idToClaim.get(id);
          if (!hit) {
            return `<sup class="text-[9px] font-mono text-zinc-400">[${id}?]</sup>`;
          }
          return citeSup(hit.index, hit.claim, id);
        })
        .join('');
    }
  );

  // 2. Replace legacy [ev-XXXXXX] taint keys
  const keyCounters = new Map<string, number>();
  rendered = rendered.replace(/\[ev-([a-f0-9]{6})\]/g, (_match, hex) => {
    const key = `ev-${hex}`;
    const claimIndices = keyToClaims.get(key);
    if (!claimIndices || claimIndices.length === 0) {
      return `<sup class="text-[9px] font-mono text-zinc-400">[?]</sup>`;
    }

    const counter = keyCounters.get(key) || 0;
    const claimIdx = claimIndices[Math.min(counter, claimIndices.length - 1)];
    keyCounters.set(key, counter + 1);

    const claim = report.claims[claimIdx];
    const label = claim.id || String(claimIdx + 1);
    return citeSup(claimIdx, claim, label);
  });

  return rendered;
}

function statusClass(status: ClaimStatus): string {
  switch (status) {
    case 'certified':
      return 'text-emerald-600 dark:text-emerald-400';
    case 'inferred':
      return 'text-sky-600 dark:text-sky-400';
    case 'unverified':
      return 'text-amber-600 dark:text-amber-400';
    case 'premise-failed':
    case 'rejected':
      return 'text-red-600 dark:text-red-400';
  }
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function citeSup(_index: number, claim: ClaimEvidence, label: string): string {
  const status = resolveClaimStatus(claim);
  const cls = statusClass(status);
  const kindPrefix = claim.kind ? `${claim.kind.toUpperCase()} · ` : '';
  const statusTag = `${kindPrefix}${status.toUpperCase()}`;
  const failedNote =
    claim.failedPremises && claim.failedPremises.length > 0
      ? ` — failed premises: ${claim.failedPremises.join(', ')}`
      : '';
  const title = escapeAttr(`[${statusTag}] ${claim.claim}${failedNote}`);
  return `<sup class="text-[9px] font-semibold ${cls}" title="${title}">[${label}]</sup>`;
}
