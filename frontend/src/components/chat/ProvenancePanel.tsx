import { useState } from 'react';
import {
  Wrench,
  Check,
  ChevronRight,
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  Quote,
  Sparkles,
  GitBranch,
  XCircle,
  HelpCircle,
} from 'lucide-react';
import type {
  ProvenanceReport,
  ClaimEvidence,
  ClaimKind,
  ClaimStatus,
} from '../../types';
import { resolveClaimId, resolveClaimStatus } from '../../lib/citations';

function toolLabel(name: string): string {
  return name.split('__').pop() || name;
}

const KIND_STYLES: Record<ClaimKind, string> = {
  observed:
    'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300',
  declared:
    'bg-violet-100 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300',
  derived:
    'bg-teal-100 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300',
  marked:
    'bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300',
};

const KIND_HELP: Record<ClaimKind, string> = {
  observed: 'Read directly from a database or API tool result',
  declared: 'Reported by a named source (paper, abstract, guideline)',
  derived: 'Computed via Python/workflow tool or over premise claims',
  marked: 'Explicit LLM inference, estimate, hypothesis, or recommendation',
};

const STATUS_HELP: Record<ClaimStatus, string> = {
  certified: 'Real taint key, matched excerpt, and all premises certified',
  inferred: 'Marked inference (or capped derivation) resting on grounded premises',
  unverified: 'Valid taint key, but quoted excerpt was not found in tool output',
  'premise-failed': 'Depends on a rejected, unverified, or failed upstream premise',
  rejected: 'Invalid/missing key, missing premises, unknown ID, or premise cycle',
};

const STATUS_BORDER: Record<ClaimStatus, string> = {
  certified: 'border-emerald-300 dark:border-emerald-800',
  inferred: 'border-sky-300 dark:border-sky-800',
  unverified: 'border-amber-300 dark:border-amber-700',
  'premise-failed': 'border-red-400 dark:border-red-700',
  rejected: 'border-red-400 dark:border-red-700',
};

const STATUS_ID_COLOR: Record<ClaimStatus, string> = {
  certified: 'text-emerald-600 dark:text-emerald-400',
  inferred: 'text-sky-600 dark:text-sky-400',
  unverified: 'text-amber-600 dark:text-amber-400',
  'premise-failed': 'text-red-600 dark:text-red-400',
  rejected: 'text-red-600 dark:text-red-400',
};

function StatusIcon({ status }: { status: ClaimStatus }) {
  const icon = (() => {
    switch (status) {
      case 'certified':
        return <Check size={11} className="text-emerald-500" />;
      case 'inferred':
        return <Sparkles size={11} className="text-sky-500" />;
      case 'unverified':
        return <AlertTriangle size={11} className="text-amber-500" />;
      case 'premise-failed':
        return <XCircle size={11} className="text-red-500" />;
      case 'rejected':
        return <ShieldAlert size={11} className="text-red-500" />;
    }
  })();

  return <span className="mt-0.5 flex-shrink-0 inline-flex">{icon}</span>;
}

function ProvenanceLegend() {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-2 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white/80 dark:bg-zinc-900/60 text-[10px]">
      <div className="space-y-1">
        <div className="text-[9px] font-semibold uppercase tracking-wider text-zinc-400">
          Kind · where it came from
        </div>
        {(['observed', 'declared', 'derived', 'marked'] as ClaimKind[]).map(k => (
          <div key={k} className="flex items-start gap-1.5">
            <span
              className={`text-[9px] font-medium px-1.5 py-0.5 rounded uppercase tracking-wide flex-shrink-0 ${KIND_STYLES[k]}`}
            >
              {k}
            </span>
            <span className="text-zinc-500 dark:text-zinc-400 leading-snug">
              {KIND_HELP[k]}
            </span>
          </div>
        ))}
      </div>
      <div className="space-y-1">
        <div className="text-[9px] font-semibold uppercase tracking-wider text-zinc-400">
          Status · backend check
        </div>
        {(
          ['certified', 'inferred', 'unverified', 'premise-failed', 'rejected'] as ClaimStatus[]
        ).map(s => (
          <div key={s} className="flex items-start gap-1.5">
            <StatusIcon status={s} />
            <span className={`font-medium flex-shrink-0 ${STATUS_ID_COLOR[s]}`}>
              {s}
            </span>
            <span className="text-zinc-500 dark:text-zinc-400 leading-snug">
              {STATUS_HELP[s]}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ClaimRow({
  claim,
  report,
  index,
  claimById,
}: {
  claim: ClaimEvidence;
  report: ProvenanceReport;
  index: number;
  claimById: Map<string, ClaimEvidence>;
}) {
  const status = resolveClaimStatus(claim);
  const id = resolveClaimId(claim, index);
  const entry = claim.evidenceKey ? report.evidenceStore[claim.evidenceKey] : undefined;
  const source = entry ? toolLabel(entry.toolName) : claim.evidenceKey;

  return (
    <div className={`border-l-2 pl-2.5 py-1 ${STATUS_BORDER[status]}`}>
      <div className="flex items-start gap-1.5">
        <StatusIcon status={status} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className={`text-[10px] font-mono font-semibold ${STATUS_ID_COLOR[status]}`}>
              [{id}]
            </span>
            {claim.kind && (
              <span
                className={`text-[9px] font-medium px-1.5 py-0.5 rounded uppercase tracking-wide ${KIND_STYLES[claim.kind]}`}
              >
                {claim.kind}
              </span>
            )}
            {status === 'premise-failed' && (
              <span className="text-[9px] font-medium px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300 uppercase tracking-wide">
                premise failed
              </span>
            )}
            {status === 'rejected' && (
              <span className="text-[9px] font-medium px-1.5 py-0.5 rounded bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300 uppercase tracking-wide">
                rejected
              </span>
            )}
            <span className="text-zinc-700 dark:text-zinc-300">{claim.claim}</span>
          </div>
        </div>
      </div>

      <div className="mt-1 ml-4 space-y-0.5">
        {source && (
          <div className="text-[10px] text-zinc-400">
            via <span className="font-medium text-zinc-500 dark:text-zinc-300">{source}</span>
          </div>
        )}

        {claim.premises && claim.premises.length > 0 && (
          <div className="flex items-center gap-1 flex-wrap text-[10px] text-zinc-400">
            <span>from</span>
            {claim.premises.map(pId => {
              const pClaim = claimById.get(pId);
              const pStatus = pClaim ? resolveClaimStatus(pClaim) : 'rejected';
              const isFailed =
                pStatus === 'rejected' ||
                pStatus === 'unverified' ||
                pStatus === 'premise-failed';
              return (
                <span
                  key={pId}
                  title={pClaim ? `${pClaim.claim} (${pStatus})` : 'Unknown premise'}
                  className={`font-mono px-1 rounded text-[9px] ${
                    isFailed
                      ? 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                      : pStatus === 'inferred'
                      ? 'bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300'
                      : 'bg-zinc-200/70 text-zinc-600 dark:bg-zinc-700/70 dark:text-zinc-300'
                  }`}
                >
                  {pId}
                </span>
              );
            })}
          </div>
        )}

        {claim.excerpt && (
          <div className="flex items-start gap-1.5 text-[10px] text-zinc-400">
            <Quote size={9} className="mt-0.5 flex-shrink-0" />
            <span className="italic line-clamp-2">{claim.excerpt}</span>
          </div>
        )}

        {claim.reasoning && (
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400">
            {claim.reasoning}
          </div>
        )}

        {claim.sourceIds && claim.sourceIds.length > 0 && (
          <div className="flex items-center gap-1 text-[10px] flex-wrap">
            {claim.sourceIds.map((sid, i) => (
              <span key={i} className="text-accent-600 dark:text-accent-400 font-mono">
                {sid}
              </span>
            ))}
          </div>
        )}

        {claim.failedPremises && claim.failedPremises.length > 0 && (
          <div className="text-[10px] text-red-500">
            Failed upstream premise{claim.failedPremises.length > 1 ? 's' : ''}:{' '}
            <span className="font-mono">{claim.failedPremises.join(', ')}</span>
          </div>
        )}

        {claim.issues && claim.issues.length > 0 ? (
          <div className="space-y-0.5">
            {claim.issues.map((issue, idx) => (
              <div
                key={idx}
                className={`text-[10px] ${
                  status === 'rejected' || status === 'premise-failed'
                    ? 'text-red-500'
                    : status === 'unverified'
                    ? 'text-amber-500'
                    : 'text-zinc-400'
                }`}
              >
                {issue}
              </div>
            ))}
          </div>
        ) : (
          status !== 'certified' &&
          status !== 'inferred' && (
            <div className="text-[10px]">
              {!claim.keyValid ? (
                <span className="text-red-500">invalid evidence key</span>
              ) : (
                <span className="text-amber-500">excerpt not found in source</span>
              )}
            </div>
          )
        )}
      </div>
    </div>
  );
}

function DependencyChainView({
  claims,
  claimById,
}: {
  claims: ClaimEvidence[];
  claimById: Map<string, ClaimEvidence>;
}) {
  // Compute topological depth for each claim so roots appear first and inferences below
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();

  function getDepth(id: string): number {
    if (depthMemo.has(id)) return depthMemo.get(id)!;
    if (visiting.has(id)) return 0; // guard cycles
    visiting.add(id);
    const c = claimById.get(id);
    const premises = c?.premises || [];
    let maxP = -1;
    for (const p of premises) {
      if (claimById.has(p)) {
        maxP = Math.max(maxP, getDepth(p));
      }
    }
    visiting.delete(id);
    const depth = maxP + 1;
    depthMemo.set(id, depth);
    return depth;
  }

  const layers = new Map<number, { claim: ClaimEvidence; id: string }[]>();
  claims.forEach((claim, i) => {
    const id = resolveClaimId(claim, i);
    const d = getDepth(id);
    const bucket = layers.get(d) || [];
    bucket.push({ claim, id });
    layers.set(d, bucket);
  });

  const sortedDepths = Array.from(layers.keys()).sort((a, b) => a - b);

  return (
    <div className="space-y-2 py-1">
      {sortedDepths.map(depth => {
        const items = layers.get(depth) || [];
        return (
          <div key={depth} className="space-y-1">
            <div className="text-[9px] font-semibold uppercase tracking-wider text-zinc-400">
              {depth === 0 ? 'Grounds (Leaves)' : `Layer ${depth}`}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {items.map(({ claim, id }) => {
                const status = resolveClaimStatus(claim);
                return (
                  <div
                    key={id}
                    className={`rounded border px-2 py-1 text-[10px] bg-white dark:bg-zinc-900/70 max-w-full ${STATUS_BORDER[status]}`}
                  >
                    <div className="flex items-center gap-1 flex-wrap">
                      <StatusIcon status={status} />
                      <span className={`font-mono font-semibold ${STATUS_ID_COLOR[status]}`}>
                        {id}
                      </span>
                      {claim.kind && (
                        <span
                          className={`text-[8px] px-1 rounded uppercase ${KIND_STYLES[claim.kind]}`}
                        >
                          {claim.kind}
                        </span>
                      )}
                      {claim.premises && claim.premises.length > 0 && (
                        <span className="text-[9px] font-mono text-zinc-400">
                          ← {claim.premises.join(', ')}
                        </span>
                      )}
                    </div>
                    <div className="text-zinc-600 dark:text-zinc-300 truncate max-w-[260px] mt-0.5">
                      {claim.claim}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default function ProvenancePanel({ report }: { report: ProvenanceReport }) {
  const [viewMode, setViewMode] = useState<'list' | 'graph'>('list');
  const [showLegend, setShowLegend] = useState(false);

  const claimById = new Map<string, ClaimEvidence>();
  report.claims.forEach((c, i) => {
    claimById.set(resolveClaimId(c, i), c);
  });

  // Compute counts mechanically (handles both new and legacy reports)
  const counts: Record<ClaimStatus, number> = {
    certified: 0,
    inferred: 0,
    unverified: 0,
    'premise-failed': 0,
    rejected: 0,
  };
  const kindCounts: Record<ClaimKind, number> = {
    observed: 0,
    declared: 0,
    derived: 0,
    marked: 0,
  };
  let hasPremiseEdges = false;

  for (const c of report.claims) {
    counts[resolveClaimStatus(c)]++;
    if (c.kind) kindCounts[c.kind]++;
    if (c.premises && c.premises.length > 0) hasPremiseEdges = true;
  }

  const failedCount = counts.rejected + counts['premise-failed'];
  const unverifiedCount = counts.unverified;
  const noClaims = report.claims.length === 0 && report.hasEvidence;
  const hasAnyKinds =
    kindCounts.observed + kindCounts.declared + kindCounts.derived + kindCounts.marked > 0;

  return (
    <details className="group text-xs mt-1.5 rounded-lg bg-zinc-50 dark:bg-zinc-800/50">
      <summary className="px-3 py-1.5 flex items-center gap-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={12}
          className="text-zinc-400 flex-shrink-0 transition-transform group-open:rotate-90"
        />
        {noClaims ? (
          <>
            <ShieldAlert size={12} className="text-amber-500 flex-shrink-0" />
            <span className="text-amber-600 dark:text-amber-400">
              No provenance claims despite tool use
            </span>
          </>
        ) : (
          <>
            {failedCount > 0 ? (
              <ShieldAlert size={12} className="text-red-500 flex-shrink-0" />
            ) : unverifiedCount > 0 ? (
              <ShieldCheck size={12} className="text-amber-500 flex-shrink-0" />
            ) : (
              <ShieldCheck size={12} className="text-emerald-500 flex-shrink-0" />
            )}
            <span className="flex items-center gap-1 flex-wrap">
              <span>
                {counts.certified} certified
                {counts.inferred > 0 && (
                  <span className="text-sky-600 dark:text-sky-400">
                    {' '}· {counts.inferred} inferred
                  </span>
                )}
                {unverifiedCount > 0 && (
                  <span className="text-amber-600 dark:text-amber-400">
                    {' '}· {unverifiedCount} unverified
                  </span>
                )}
                {counts['premise-failed'] > 0 && (
                  <span className="text-red-600 dark:text-red-400">
                    {' '}· {counts['premise-failed']} premise-failed
                  </span>
                )}
                {counts.rejected > 0 && (
                  <span className="text-red-600 dark:text-red-400">
                    {' '}· {counts.rejected} rejected
                  </span>
                )}
                {report.uncitedKeys.length > 0 &&
                  ` · ${report.uncitedKeys.length} unused source${report.uncitedKeys.length !== 1 ? 's' : ''}`}
              </span>
            </span>
          </>
        )}
      </summary>

      <div className="px-3 pb-2 space-y-2">
        {/* Warrant ratio bar + view/legend toggles */}
        {(hasAnyKinds || hasPremiseEdges || report.claims.length > 0) && (
          <div className="flex items-center justify-between gap-2 pt-1 border-t border-zinc-200/70 dark:border-zinc-700/70 flex-wrap">
            <div className="flex items-center gap-1 flex-wrap">
              {(['observed', 'declared', 'derived', 'marked'] as ClaimKind[]).map(k =>
                kindCounts[k] > 0 ? (
                  <span
                    key={k}
                    className={`text-[9px] font-medium px-1.5 py-0.5 rounded ${KIND_STYLES[k]}`}
                  >
                    {kindCounts[k]} {k}
                  </span>
                ) : null
              )}
            </div>
            <div className="flex items-center gap-1">
              {hasPremiseEdges && (
                <button
                  type="button"
                  onClick={() => setViewMode(v => (v === 'list' ? 'graph' : 'list'))}
                  className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-700/70 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-300/70 dark:hover:bg-zinc-600/70 transition-colors"
                >
                  <GitBranch size={10} />
                  {viewMode === 'list' ? 'Dependency chain' : 'Claim list'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowLegend(v => !v)}
                aria-expanded={showLegend}
                className={`flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded transition-colors ${
                  showLegend
                    ? 'bg-accent-100 text-accent-700 dark:bg-accent-900/40 dark:text-accent-300'
                    : 'bg-zinc-200/70 dark:bg-zinc-700/70 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-300/70 dark:hover:bg-zinc-600/70'
                }`}
              >
                <HelpCircle size={10} />
                Legend
              </button>
            </div>
          </div>
        )}

        {showLegend && <ProvenanceLegend />}

        {viewMode === 'graph' && hasPremiseEdges ? (
          <DependencyChainView claims={report.claims} claimById={claimById} />
        ) : (
          report.claims.map((claim, i) => (
            <ClaimRow
              key={resolveClaimId(claim, i)}
              claim={claim}
              report={report}
              index={i}
              claimById={claimById}
            />
          ))
        )}

        {report.uncitedKeys.length > 0 && (
          <div className="mt-2 pt-2 border-t border-zinc-200 dark:border-zinc-700">
            <div className="text-[10px] font-semibold text-zinc-400 uppercase tracking-wide mb-1">
              Unused sources
            </div>
            {report.uncitedKeys.map(key => {
              const entry = report.evidenceStore[key];
              return (
                <div
                  key={key}
                  className="flex items-center gap-1.5 text-[10px] text-zinc-400 py-0.5"
                >
                  <Wrench size={9} className="flex-shrink-0" />
                  <span className="font-medium">
                    {entry ? toolLabel(entry.toolName) : key}
                  </span>
                  {entry && (
                    <span className="truncate max-w-xs">
                      {entry.content.slice(0, 80)}
                      {entry.content.length > 80 ? '...' : ''}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </details>
  );
}
