// Token Radar v2 valuation model and farm-plan engine.
//
// Reads the sealed DefiLlama snapshot and ranks 200 pre-token protocols (all 40 watchlist protocols
// at or above the $50M TVL floor plus the top 160 rankable early pre-token protocols below the floor
// by TVL). Live-token protocols are strictly separated and used only as empirical valuation
// comparables and in the dedicated Live Comparables view.
//
// Full expected-value formula (never per-protocol-name hardcoded):
//
//   1. Empirical Category Multiple (cat_mult):
//      From all live-token protocols in the snapshot with mcap_usd > 0, tvl_usd >= floor_usd ($50M),
//      category !== 'CEX', and non-versioned name (excludes legacy sub-pools like Aave V2 whose full
//      parent mcap is divided by a fraction of protocol TVL):
//        ratio_i     = clamp(mcap_usd / tvl_usd, 0.01, 1.00)     (winsorize extreme L1/bridge outliers)
//        global_med  = median(ratio_i across all live comparables)
//        cat_med     = median(ratio_i within category)
//        shrunk      = (n / (n + 4)) * cat_med + (4 / (n + 4)) * global_med   (if n = 0 -> global_med)
//        cat_mult    = clamp(shrunk, 0.01, 0.60)
//
//   2. Launch-Likelihood Factor (launch_prob):
//      Category-level prior probability in [0.15, 0.85] reflecting token-issuance precedent:
//      high for DeFi primitives & chains with points/airdrop playbooks (Chain, Derivatives/Perps,
//      Dexs, Lending, Restaking, Basis Trading, Yield); low for fee-based service/issuer businesses
//      (Risk Curators, Payments, RWA, CeDeFi, Insurance, Staking Pool, Canonical Bridge).
//
//   3. Damped 7d Growth Adjustment (growth_mult):
//        g           = clamp(change_7d, -60, 150)   (null -> 0, flagged 'missing_growth')
//        growth_mult = 1 + 0.25 * tanh(g / 40)      (smoothly bounded ~[0.77, 1.25])
//
//   4. Maturity Window Adjustment (maturity_mult):
//      Age in days from listed_at to snapshot.as_of:
//        age === null    -> 0.90 (flagged 'missing_age')
//        age < 180d      -> 0.65 + (age / 180) * 0.45         (unproven ramp 0.65 -> 1.10)
//        180d..730d      -> 1.10                              (6-24m peak TGE window)
//        age > 730d      -> max(0.75, 1.10 - ((age - 730) / 1095) * 0.35) (gradual decay)
//
//   5. Chain Breadth Bonus (breadth_mult):
//        breadth_mult = min(1.15, 1 + 0.05 * log2(max(1, chains.length)))
//
//   Expected Implied Value:
//        implied_value_usd = max(1, round(tvl_usd * cat_mult * launch_prob * growth_mult * maturity_mult * breadth_mult))

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Category launch-likelihood prior entry. */
export interface LaunchPrior {
  category: string;
  likelihood: number;
  tier: 'High' | 'Moderate' | 'Low';
  rationale: string;
}

/** Empirical valuation multiple derived from snapshot live comparables. */
export interface EmpiricalCategoryStat {
  category: string;
  comp_count: number;
  raw_median: number | null;
  shrunk_multiple: number;
  launch_likelihood: number;
  launch_tier: 'High' | 'Moderate' | 'Low';
  launch_rationale: string;
  board_count: number;
  board_tvl_usd: number;
  board_implied_usd: number;
}

/** Model parameters exposed to the dashboard and its live Model Sandbox. */
export interface ModelConstants {
  base_multiple: number;
  base_scale: number;
  shrinkage_prior_n: number;
  comp_ratio_floor: number;
  comp_ratio_cap: number;
  cat_multiple_floor: number;
  cat_multiple_cap: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  growth_scale: number;
  maturity_young_floor: number;
  maturity_peak: number;
  maturity_peak_start_days: number;
  maturity_peak_end_days: number;
  maturity_old_floor: number;
  maturity_decay_span_days: number;
  maturity_unknown: number;
  breadth_step: number;
  breadth_cap: number;
  default_launch_likelihood: number;
}

export const MODEL_VERSION = 'radar-2.0';
export const EARLY_ROWS = 160;

export const MODEL: ModelConstants = {
  base_multiple: 0.082,
  base_scale: 1.0,
  shrinkage_prior_n: 4,
  comp_ratio_floor: 0.01,
  comp_ratio_cap: 1.0,
  cat_multiple_floor: 0.01,
  cat_multiple_cap: 0.6,
  growth_weight: 0.25,
  growth_floor: -60,
  growth_cap: 150,
  growth_scale: 40,
  maturity_young_floor: 0.65,
  maturity_peak: 1.1,
  maturity_peak_start_days: 180,
  maturity_peak_end_days: 730,
  maturity_old_floor: 0.75,
  maturity_decay_span_days: 1095,
  maturity_unknown: 0.9,
  breadth_step: 0.05,
  breadth_cap: 1.15,
  default_launch_likelihood: 0.5,
};

/** Category launch-likelihood rules (general business-model priors, never per-name). */
export const LAUNCH_PRIORS: readonly LaunchPrior[] = [
  { category: 'Chain', likelihood: 0.85, tier: 'High', rationale: 'L1/L2 networks almost universally launch a native gas and staking token.' },
  { category: 'Perpetuals', likelihood: 0.85, tier: 'High', rationale: 'Perp venues rely heavily on points seasons, fee rebates, and liquidity tokens.' },
  { category: 'Derivatives', likelihood: 0.85, tier: 'High', rationale: 'Onchain derivatives platforms have top-tier points-to-airdrop precedent.' },
  { category: 'Dexs', likelihood: 0.8, tier: 'High', rationale: 'Spot AMMs and orderbooks routinely issue governance and liquidity-mining tokens.' },
  { category: 'Lending', likelihood: 0.8, tier: 'High', rationale: 'Money markets have deep precedent for governance and safety-module tokens.' },
  { category: 'Uncollateralized Lending', likelihood: 0.8, tier: 'High', rationale: 'Credit protocols commonly launch underwriting and governance tokens.' },
  { category: 'Restaking', likelihood: 0.8, tier: 'High', rationale: 'Shared-security networks center growth around points programs and staking tokens.' },
  { category: 'Collateral Markets', likelihood: 0.8, tier: 'High', rationale: 'Modular restaking and collateral layers follow the shared-security token playbook.' },
  { category: 'Basis Trading', likelihood: 0.75, tier: 'High', rationale: 'Delta-neutral synthetic dollar protocols frequently convert points into governance tokens.' },
  { category: 'Prediction Market', likelihood: 0.75, tier: 'High', rationale: 'Prediction venues have strong volume-incentive and market-resolution token precedent.' },
  { category: 'Yield', likelihood: 0.7, tier: 'High', rationale: 'Yield-splitting and boosted-yield apps widely adopt ve-tokenomics.' },
  { category: 'Yield Aggregator', likelihood: 0.7, tier: 'High', rationale: 'Vault aggregators frequently tokenize fee share and gauge weights.' },
  { category: 'Leveraged Farming', likelihood: 0.7, tier: 'High', rationale: 'Leveraged yield apps typically bootstrap liquidity via points and token emissions.' },
  { category: 'Farm', likelihood: 0.7, tier: 'High', rationale: 'Farming hubs are built around incentive distribution and token launches.' },
  { category: 'Governance Incentives', likelihood: 0.7, tier: 'High', rationale: 'Bribe and vote-escrow marketplaces commonly issue coordination tokens.' },
  { category: 'CDP', likelihood: 0.55, tier: 'Moderate', rationale: 'CDP issuers sometimes pair with a governance token, though some stay collateral-only.' },
  { category: 'Dual-Token Stablecoin', likelihood: 0.55, tier: 'Moderate', rationale: 'Stablecoin protocols split between tokenized governance and fee-only wrappers.' },
  { category: 'Liquid Restaking', likelihood: 0.55, tier: 'Moderate', rationale: 'Many LRTs run points campaigns, though some are ecosystem-bundled wrappers.' },
  { category: 'Liquid Staking', likelihood: 0.55, tier: 'Moderate', rationale: 'Independent LSTs often launch tokens, whereas exchange/chain LSTs rarely do.' },
  { category: 'Liquidity Manager', likelihood: 0.55, tier: 'Moderate', rationale: 'Active LP managers occasionally launch fee-sharing tokens alongside partner incentives.' },
  { category: 'Indexes', likelihood: 0.55, tier: 'Moderate', rationale: 'Onchain index protocols show mixed token issuance vs management-fee models.' },
  { category: 'Privacy', likelihood: 0.55, tier: 'Moderate', rationale: 'Privacy networks sometimes launch relayer/governance tokens, subject to regulatory risk.' },
  { category: 'Launchpad', likelihood: 0.55, tier: 'Moderate', rationale: 'Launchpads frequently use staking tiers, though fee-only models exist.' },
  { category: 'Onchain Capital Allocator', likelihood: 0.5, tier: 'Moderate', rationale: 'Allocator vaults straddle DeFi yield protocols and B2B asset-management mandates.' },
  { category: 'Bridge', likelihood: 0.5, tier: 'Moderate', rationale: 'Third-party bridges often tokenize validator security, while app bridges do not.' },
  { category: 'Cross Chain Bridge', likelihood: 0.5, tier: 'Moderate', rationale: 'Messaging and cross-chain routers show mixed standalone token issuance.' },
  { category: 'Decentralized BTC', likelihood: 0.45, tier: 'Moderate', rationale: 'BTC wrapper ecosystems often monetize mint/redeem spreads before considering a token.' },
  { category: 'Anchor BTC', likelihood: 0.45, tier: 'Moderate', rationale: 'BTC peg infrastructure frequently stays embedded inside a parent chain or custodian.' },
  { category: 'RWA', likelihood: 0.35, tier: 'Low', rationale: 'Regulated real-world asset issuers face securities friction and mostly earn management fees.' },
  { category: 'Staking Pool', likelihood: 0.3, tier: 'Low', rationale: 'Validator staking pools typically monetize staking commission without a token.' },
  { category: 'CeDeFi', likelihood: 0.3, tier: 'Low', rationale: 'Custodial/hybrid yield desks face compliance constraints that limit retail airdrops.' },
  { category: 'Insurance', likelihood: 0.3, tier: 'Low', rationale: 'Cover underwriting venues rarely run wide retail token airdrops.' },
  { category: 'Canonical Bridge', likelihood: 0.25, tier: 'Low', rationale: 'Rollup canonical bridges belong to the host chain and rarely launch a separate token.' },
  { category: 'Stablecoin Wrapper', likelihood: 0.25, tier: 'Low', rationale: 'Thin stablecoin wrappers rarely justify a standalone governance token.' },
  { category: 'Crypto Card Issuer', likelihood: 0.25, tier: 'Low', rationale: 'Card fintechs monetize interchange fees rather than speculative token emissions.' },
  { category: 'Risk Curators', likelihood: 0.15, tier: 'Low', rationale: 'Advisory and vault-curation firms monetize performance fees on third-party markets and rarely issue tokens.' },
  { category: 'Payments', likelihood: 0.15, tier: 'Low', rationale: 'Open settlement and payment rails operate on routing fees without a speculative token.' },
];

const LAUNCH_PRIOR_MAP = new Map<string, LaunchPrior>(LAUNCH_PRIORS.map((p) => [p.category, p]));

export interface FarmStep {
  phase: string;
  text: string;
  cost: string;
  time: string;
}

export interface RowModelBreakdown {
  base_multiple: number;
  category_multiple: number;
  category_comp_count: number;
  category_raw_median: number | null;
  launch_likelihood: number;
  growth_pct: number | null;
  growth_clamped_pct: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  effective_multiple: number;
  age_days: number | null;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  implied_multiple: number;
  launch_likelihood: number;
  confidence: 'A' | 'B' | 'C';
  evidence_score: number;
  thesis: string;
  flags: string[];
  model: RowModelBreakdown;
  farm_steps: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  implied_value_usd: number;
  implied_multiple: number;
  launch_likelihood: number;
  confidence: 'A' | 'B' | 'C';
  evidence_score: number;
  thesis: string;
  flags: string[];
  model: RowModelBreakdown;
  farm_steps: string[];
}

export interface LiveComparableRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  mcap_tvl_ratio: number;
  winsorized_ratio: number;
  change_7d: number | null;
  symbol: string | null;
  listed_at: string | null;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  total_protocols_scanned: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_total_size: number;
  live_size: number;
  top10_implied_usd: number;
  total_implied_usd: number;
  global_median_multiple: number;
  empirical_multiples: EmpiricalCategoryStat[];
  launch_priors: LaunchPrior[];
  rows: RadarRow[];
  live: LiveComparableRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name);
}

export function priorForCategory(category: string | null): LaunchPrior {
  const key = category ?? 'Other';
  const found = LAUNCH_PRIOR_MAP.get(key);
  if (found) return found;
  return {
    category: key,
    likelihood: MODEL.default_launch_likelihood,
    tier: 'Moderate',
    rationale: 'Unclassified or niche category uses the neutral 50% prior.',
  };
}

/** Extract the qualifying $50M+ non-CEX non-versioned live comparables from the snapshot. */
export function liveComparables(snapshot: Snapshot, model: ModelConstants = MODEL): LiveComparableRow[] {
  return snapshot.protocols
    .filter(
      (p) =>
        p.mcap_usd !== null &&
        p.mcap_usd > 0 &&
        p.tvl_usd >= snapshot.floor_usd &&
        p.category !== 'CEX' &&
        !VERSIONED.test(p.name),
    )
    .map((p) => {
      const mcap = p.mcap_usd!;
      const raw = mcap / p.tvl_usd;
      return {
        slug: p.slug,
        name: p.name,
        category: p.category,
        chains: p.chains,
        tvl_usd: p.tvl_usd,
        mcap_usd: mcap,
        mcap_tvl_ratio: round4(raw),
        winsorized_ratio: round4(clamp(raw, model.comp_ratio_floor, model.comp_ratio_cap)),
        change_7d: p.change_7d,
        symbol: p.symbol,
        listed_at: p.listed_at,
      };
    })
    .sort((a, b) => b.mcap_usd - a.mcap_usd || byCodeUnit(a.slug, b.slug));
}

/** Empirical category multiple table computed purely from the snapshot's live comparables. */
export function buildEmpiricalMultiples(
  live: LiveComparableRow[],
  model: ModelConstants = MODEL,
): { globalMedian: number; byCategory: Map<string, { comp_count: number; raw_median: number | null; shrunk_multiple: number }> } {
  const ratios = live.map((p) => p.winsorized_ratio);
  const globalMedian = ratios.length > 0 ? median(ratios) : model.base_multiple;
  const grouped = new Map<string, number[]>();
  for (const p of live) {
    const c = p.category ?? 'Other';
    const arr = grouped.get(c);
    if (arr) arr.push(p.winsorized_ratio);
    else grouped.set(c, [p.winsorized_ratio]);
  }
  const byCategory = new Map<string, { comp_count: number; raw_median: number | null; shrunk_multiple: number }>();
  for (const [cat, vals] of grouped.entries()) {
    const n = vals.length;
    const rawMed = median(vals);
    const w = n / (n + model.shrinkage_prior_n);
    const shrunk = w * rawMed + (1 - w) * globalMedian;
    byCategory.set(cat, {
      comp_count: n,
      raw_median: round4(rawMed),
      shrunk_multiple: round4(clamp(shrunk, model.cat_multiple_floor, model.cat_multiple_cap)),
    });
  }
  return { globalMedian: round4(clamp(globalMedian, model.cat_multiple_floor, model.cat_multiple_cap)), byCategory };
}

export function growthMultiplier(change7d: number | null, model: ModelConstants = MODEL): { clamped: number; mult: number } {
  if (change7d === null || !Number.isFinite(change7d)) return { clamped: 0, mult: 1.0 };
  const clamped = clamp(change7d, model.growth_floor, model.growth_cap);
  const mult = 1 + model.growth_weight * Math.tanh(clamped / model.growth_scale);
  return { clamped: round4(clamped), mult };
}

export function maturityMultiplier(age: number | null, model: ModelConstants = MODEL): number {
  if (age === null) return model.maturity_unknown;
  if (age < model.maturity_peak_start_days) {
    const frac = Math.max(0, age) / model.maturity_peak_start_days;
    return model.maturity_young_floor + frac * (model.maturity_peak - model.maturity_young_floor);
  }
  if (age <= model.maturity_peak_end_days) return model.maturity_peak;
  const past = age - model.maturity_peak_end_days;
  const decay = (past / model.maturity_decay_span_days) * (model.maturity_peak - model.maturity_old_floor);
  return Math.max(model.maturity_old_floor, model.maturity_peak - decay);
}

export function breadthMultiplier(chains: string[], model: ModelConstants = MODEL): number {
  const count = Math.max(1, chains.length);
  return Math.min(model.breadth_cap, 1 + model.breadth_step * Math.log2(count));
}

function fmtUsdCompact(n: number): string {
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${Math.round(n / 1e3)}K`;
  return `$${Math.round(n)}`;
}

function buildThesis(
  p: SnapshotProtocol,
  watchlist: boolean,
  breakdown: RowModelBreakdown,
  flags: string[],
): string {
  const tier = watchlist ? 'Watchlist' : 'Early';
  const cat = p.category ?? 'Other';
  const compNote =
    breakdown.category_comp_count > 0
      ? `${breakdown.category_multiple.toFixed(3)}x ${cat} (n=${breakdown.category_comp_count})`
      : `${breakdown.category_multiple.toFixed(3)}x global med (0 comps)`;
  const lpPct = Math.round(breakdown.launch_likelihood * 100);

  const drivers: string[] = [];
  if (breakdown.age_days === null) {
    drivers.push('age unknown (0.90x)');
  } else if (breakdown.age_days >= 180 && breakdown.age_days <= 730) {
    drivers.push(`peak ${Math.round(breakdown.age_days / 30)}m window`);
  } else if (breakdown.age_days < 180) {
    drivers.push(`young ${breakdown.age_days}d (${breakdown.maturity_multiplier.toFixed(2)}x)`);
  } else {
    drivers.push(`mature ${(breakdown.age_days / 365).toFixed(1)}y (${breakdown.maturity_multiplier.toFixed(2)}x)`);
  }

  if (p.change_7d === null || flags.includes('missing_growth')) {
    drivers.push('7d missing');
  } else if (p.change_7d >= 5) {
    drivers.push(`+${p.change_7d.toFixed(1)}% 7d`);
  } else if (p.change_7d <= -10) {
    drivers.push(`${p.change_7d.toFixed(1)}% 7d drag`);
  }

  if (p.chains.length >= 4) {
    drivers.push(`${p.chains.length} chains (+${Math.round((breakdown.breadth_multiplier - 1) * 100)}%)`);
  }

  return `${tier} ${fmtUsdCompact(p.tvl_usd)} × ${compNote}, ${lpPct}% prior; ${drivers.join(', ')}.`;
}

function computeEvidence(
  p: SnapshotProtocol,
  floorUsd: number,
  compCount: number,
  age: number | null,
  launchLikelihood: number,
): { score: number; grade: 'A' | 'B' | 'C' } {
  let score = 0;
  if (p.change_7d !== null) score += 15;
  if (age !== null) score += 15;
  score += compCount >= 3 ? 25 : compCount >= 1 ? 15 : 5;
  score += p.tvl_usd >= floorUsd ? 25 : p.tvl_usd >= 20_000_000 ? 15 : 8;
  score += age !== null && age >= 180 && age <= 730 ? 10 : age !== null ? 5 : 0;
  score += launchLikelihood >= 0.5 ? 10 : 4;
  const grade: 'A' | 'B' | 'C' = score >= 80 ? 'A' : score >= 60 ? 'B' : 'C';
  return { score, grade };
}

// ---------------------------------------------------------------- Farm Plan Engine

export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and verify points on the protocol app.`;
  return s;
}

function primaryChainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its primary chain';
}

function isHighGasChain(chain: string): boolean {
  return chain === 'Ethereum' || chain === 'Bitcoin';
}

function capitalTierFor(tvlUsd: number): number {
  if (tvlUsd >= 1_000_000_000) return 500;
  if (tvlUsd >= 250_000_000) return 300;
  if (tvlUsd >= 50_000_000) return 200;
  if (tvlUsd >= 15_000_000) return 100;
  return 50;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 75;
  if (age <= 730) return 50;
  return 35;
}

function categoryDeployAction(p: SnapshotProtocol, capital: number, chain: string): { deploy: string; weekly: string; risk: string } {
  const c = (p.category ?? '').toLowerCase();
  const n = p.name;
  if (c.includes('lending')) {
    return {
      deploy: `Supply $${capital} of USDC or blue-chip collateral to ${n} on ${chain} and borrow ~35% LTV in a correlated asset so you qualify for both supply and borrow incentives while keeping health factor above 2.0.`,
      weekly: `Rebalance collateral on ${n} once per week (repay or top up $10-$25 and claim accrued interest) on irregular weekdays to show organic borrower activity across snapshots.`,
      risk: `Smart-contract bug, oracle manipulation, or utilization-spike bad debt on ${n}; keep LTV conservative to prevent liquidation during sudden market drops.`,
    };
  }
  if (c === 'dexs') {
    return {
      deploy: `Provide $${capital} into a deep 50/50 major pair LP pool on ${n} (${chain}) and execute 2-3 organic spot swaps across distinct pairs so the wallet registers as both LP and active trader.`,
      weekly: `Run 1-2 real spot swaps ($25-$50 notional) and harvest or compound LP fees on ${n} every week, varying sizes and days to avoid automated sybil patterns.`,
      risk: `Impermanent loss in volatile LP pairs, pool smart-contract risk, and routing slippage on ${n}; stick to audited high-TVL pools rather than illiquid micro-caps.`,
    };
  }
  if (c.includes('perpetual') || c.includes('derivative')) {
    return {
      deploy: `Deposit $${capital} USDC as cross-margin on ${n} (${chain}) and open a low-leverage (1-2x) hedged or delta-neutral position to build qualifying open interest without liquidation exposure.`,
      weekly: `Close and reopen one low-leverage maker limit trade ($50-$150 notional) on ${n} each week to accumulate steady maker/taker volume and weekly active-trader checkpoints.`,
      risk: `Funding-rate inversion, liquidation during sharp wick moves, ADL/insurance-fund shortfall, and smart-contract exploits on ${n}; cap leverage at 2x.`,
    };
  }
  if (c.includes('restak') || c.includes('collateral market')) {
    return {
      deploy: `Stake or deposit $${capital} of native LST/staking collateral into ${n} on ${chain}, delegate to an active operator/vault, and confirm receipt shares accrue protocol points.`,
      weekly: `Check operator delegation health, slashing parameters, and points accrual on ${n} weekly, adding a small top-up or secondary vault deposit every 2-3 weeks.`,
      risk: `Smart-contract risk, operator slashing, withdrawal-queue lockups (7-14d unbonding), and LRT secondary-market depeg during stressed exits on ${n}.`,
    };
  }
  if (c.includes('basis')) {
    return {
      deploy: `Mint or acquire $${capital} of ${n}'s delta-neutral synthetic yield asset on ${chain} and stake it into the protocol's staked vault (or eligible LP) to stack funding yield and points.`,
      weekly: `Review funding-rate carry, mint/redeem peg spread, and points multiplier tiers on ${n} weekly, rotating a small fraction if new boosted vaults open.`,
      risk: `Negative perp funding compressing or reversing yield, exchange-custody/counterparty risk, and synthetic stablecoin depeg risk during sharp drawdowns on ${n}.`,
    };
  }
  if (c.includes('yield') || c.includes('farm') || c.includes('governance incentives')) {
    return {
      deploy: `Deposit $${capital} into ${n}'s flagship audited yield vault or incentive market on ${chain}, avoiding long fixed-term lockups unless the boosted multiplier clearly justifies illiquidity.`,
      weekly: `Claim, compound, or vote-direct weekly rewards on ${n} and verify vault APY and points accrual stay active after epoch rollovers.`,
      risk: `Composable smart-contract risk across both ${n} and its underlying yield venues, plus potential strategy drawdown or lockup illiquidity.`,
    };
  }
  if (c.includes('cdp') || c.includes('dual-token stablecoin')) {
    return {
      deploy: `Lock $${capital} of blue-chip collateral in a ${n} CDP vault on ${chain} at >=220% collateralization, mint the protocol stablecoin, and stake it in the stability pool or flagship LP.`,
      weekly: `Monitor collateral ratio and stability-pool rewards on ${n} weekly, adjusting collateral by a small amount to keep onchain CDP activity fresh.`,
      risk: `Collateral price drops triggering liquidation penalties, stablecoin depeg below $1, and smart-contract or redemption-mechanism risk on ${n}.`,
    };
  }
  if (c.includes('allocator')) {
    return {
      deploy: `Deposit $${capital} USDC or ETH into ${n}'s highest-TVL flagship allocator vault on ${chain} and keep the vault receipt shares in the same wallet (do not transfer between wallets).`,
      weekly: `Check vault allocation shifts and partner points integrations on ${n} weekly, making one modest deposit or claim action every 1-2 weeks.`,
      risk: `Multi-protocol strategy exposure (failures in underlying vaults propagate upward), withdrawal cooldowns, and moderate (50%) chance ${n} remains a fee-only allocator.`,
    };
  }
  if (c.includes('curator')) {
    return {
      deploy: `Deposit $${capital} USDC into a ${n}-curated vault on ${chain}, verifying you also earn base lending yield and underlying market incentives because risk curators rarely launch standalone tokens.`,
      weekly: `Audit curated market utilization, collateral caps, and curator fee changes on ${n} weekly, keeping the deposit active only while net base yield remains competitive.`,
      risk: `Low launch likelihood (15%): ${n} operates a fee-based risk-curation business and may never issue a token; also carries underlying lending-market bad-debt and smart-contract risk.`,
    };
  }
  if (c.includes('rwa')) {
    return {
      deploy: `Acquire or mint $${capital} of ${n}'s yield-bearing RWA token on ${chain} (completing KYC only if comfortable with jurisdiction terms) and hold the receipt onchain in your farming wallet.`,
      weekly: `Verify NAV accrual, issuer reserve attestations, and secondary DEX liquidity on ${n} weekly rather than churning high-spread trades.`,
      risk: `Low launch likelihood (35%): regulated RWA issuers frequently avoid retail token airdrops due to securities rules; also carries issuer custody, KYC gating, and redemption-delay risk.`,
    };
  }
  if (c === 'chain') {
    return {
      deploy: `Bridge $${capital} USDC plus native gas onto ${n} (${chain}) and interact with 2-3 native ecosystem apps (swap, lend, or LP) so the wallet builds genuine multi-contract chain history.`,
      weekly: `Send 2-3 varied transactions across native dApps on ${n} every week across distinct days to build active-week streak and contract diversity.`,
      risk: `Bridge smart-contract risk, thin native ecosystem liquidity, and sequencer downtime on ${n}; never leave more than your planned farm allocation bridged.`,
    };
  }
  if (c.includes('bridge')) {
    return {
      deploy: `Bridge $${capital} USDC through ${n} to ${chain} and execute a real follow-on swap or deposit on the destination chain so volume is never classified as wash bridging.`,
      weekly: `Perform one genuine cross-chain transfer ($50-$100) via ${n} every 1-2 weeks paired with destination-chain usage, avoiding round-trip ping-pong transfers.`,
      risk: `Cross-chain messaging/bridge exploit risk and relayer congestion on ${n}; canonical/app bridges also carry lower odds of issuing an independent token.`,
    };
  }
  if (c.includes('prediction')) {
    return {
      deploy: `Fund $${capital} USDC on ${n} (${chain}) and place disciplined limit orders across 3-5 liquid markets to accumulate real maker/taker volume without taking unhedged binary gambles.`,
      weekly: `Manage open orders, redeem resolved markets, and place 2-3 fresh small limit positions ($15-$30) on ${n} each week to maintain consistent active-week volume.`,
      risk: `Binary outcome loss, thin orderbook spreads, oracle resolution disputes, and smart-contract custody risk on ${n}.`,
    };
  }
  if (c.includes('staking')) {
    return {
      deploy: `Stake or delegate $${capital} of the native asset through ${n} on ${chain}, keeping the staked receipt in your wallet or supplying it as collateral in one whitelisted DeFi pool.`,
      weekly: `Confirm validator uptime, staking reward accrual, and any announced partner points on ${n} weekly before committing additional capital.`,
      risk: `Low-to-moderate launch likelihood (many staking pools only charge commission), validator slashing, unbonding lockups, and LST depeg risk on ${n}.`,
    };
  }
  if (c.includes('insurance')) {
    return {
      deploy: `Deposit $${capital} into ${n}'s underwriting/staking pool on ${chain} (or purchase a small active cover policy on a protocol you use) to record genuine participation.`,
      weekly: `Review active claim votes, pool solvency ratio, and lockup expiry dates on ${n} weekly.`,
      risk: `Low launch likelihood (30%): underwriting venues rarely run wide retail airdrops; capital in underwriting pools can be slashed to pay verified claims.`,
    };
  }
  if (c.includes('payment') || c.includes('card')) {
    return {
      deploy: `Fund $${capital} on ${n} (${chain}) and execute 2-3 genuine payment or settlement transfers with real counterparties rather than circular self-transfers.`,
      weekly: `Complete one organic payment or channel settlement via ${n} weekly only if normal usage justifies fees, since payment rails rarely run speculative airdrops.`,
      risk: `Very low launch likelihood (15-25%): payment rails and card issuers monetize routing/interchange fees and are unlikely to launch a token; also carries counterparty and channel-liquidity risk.`,
    };
  }
  return {
    deploy: `Deposit $${capital} USDC into ${n}'s main audited pool or vault on ${chain}, keeping the receipt position open in your dedicated farming wallet.`,
    weekly: `Complete one organic qualifying interaction (top-up, claim, swap, or rebalance) on ${n} each week on irregular days to stay active across snapshots.`,
    risk: `Smart-contract exploit risk, stable/receipt depeg or withdrawal delays, and uncertainty over whether ${n} will ever issue a transferable token.`,
  };
}

export function farmSteps(p: SnapshotProtocol, age: number | null, launchLikelihood: number, flags: string[]): FarmStep[] {
  const chain = primaryChainOf(p);
  const capital = capitalTierFor(p.tvl_usd);
  const hold = holdDaysFor(age);
  const highGas = isHighGasChain(chain);
  const setupGas = highGas ? '$15-$25' : '$2-$5';
  const weeklyGas = highGas ? '$6-$12/week' : '$0.50-$2/week';
  const secondaryChain = p.chains.length > 1 ? p.chains[1]! : null;
  const spec = categoryDeployAction(p, capital, chain);

  const flagNotes: string[] = [];
  if (flags.includes('missing_growth')) flagNotes.push('7d TVL change is unreported in snapshot');
  if (flags.includes('missing_age')) flagNotes.push('listing age is unreported');
  if (flags.includes('sharp_7d_outflow')) flagNotes.push('TVL fell >10% over 7d—verify outflows before depositing');
  if (launchLikelihood <= 0.35 && !spec.risk.toLowerCase().includes('likelihood')) {
    flagNotes.push(`low ${Math.round(launchLikelihood * 100)}% category launch prior—protocol may never launch a token`);
  }
  const extraRisk = flagNotes.length > 0 ? ` Data caveat: ${flagNotes.join('; ')}.` : '';

  const multiChainNote = secondaryChain
    ? ` If ${p.name} runs points across chains, keep 80% on ${chain} and test a small interaction on ${secondaryChain}.`
    : '';

  return [
    {
      phase: 'Wallet & Sybil Hygiene',
      text: `Provision a dedicated farming wallet for ${p.name} on ${chain}, funded cleanly from a primary CEX withdrawal or aged main wallet (never fan out identical transfers across wallets), and hold a native gas buffer.`,
      cost: `${setupGas} gas buffer + <$2 funding fee`,
      time: '10 minutes setup',
    },
    {
      phase: 'Core Deployment',
      text: `${spec.deploy}${multiChainNote}`,
      cost: `$${capital} deployed capital + ${setupGas} entry gas`,
      time: '15-20 minutes',
    },
    {
      phase: 'Weekly Cadence',
      text: spec.weekly,
      cost: `${weeklyGas} in gas and swap spread`,
      time: '10 minutes/week',
    },
    {
      phase: 'Snapshot Hold Window',
      text: `Hold the $${capital} position on ${p.name} for at least ${hold} days (${age === null ? 'unknown age baseline' : age < 180 ? 'young <6m protocol needs multi-season window' : age <= 730 ? 'prime 6-24m TGE window' : 'mature >2y protocol—cap lockup time'}) to span multiple points epochs.`,
      cost: `$${capital} capital tied up (~5-8% APR opportunity cost)`,
      time: `${hold} days elapsed`,
    },
    {
      phase: 'Points & Claim Hygiene',
      text: `After 7 days, confirm points or leaderboard accrual on ${p.name}'s official app; bookmark the verified domain, claim only from official announcements, and revoke unused token allowances upon exit.`,
      cost: `$0 to verify (${highGas ? '$4-$8' : '<$1'} to revoke allowances)`,
      time: '10 minutes',
    },
    {
      phase: 'Farm Log & Exit Rule',
      text: `Record wallet address, entry/exit tx hashes, chain (${chain}), capital ($${capital}), and cumulative gas in a farm log; set a hard unwind trigger if TVL drops >30% or no points program appears within ${hold} days.`,
      cost: '$0 (local spreadsheet or notes)',
      time: '5 minutes/week',
    },
    {
      phase: 'Risk & Dilution Check',
      text: `Explicit risk check: ${spec.risk}${extraRisk}`,
      cost: `Up to $${capital} principal at risk in exploit or depeg`,
      time: '5 minutes pre-deposit audit',
    },
  ];
}

// ---------------------------------------------------------------- Board Builder

function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

export function buildBoard(
  snapshot: Snapshot,
  model: ModelConstants = MODEL,
): { board: BoardRow[]; live: LiveComparableRow[]; globalMedian: number; empirical: EmpiricalCategoryStat[] } {
  const index = bySlug(snapshot.protocols);
  const wlSet = new Set(snapshot.watchlist);
  const live = liveComparables(snapshot, model);
  const { globalMedian, byCategory } = buildEmpiricalMultiples(live, model);

  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || byCodeUnit(a.slug, b.slug))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => {
    const catKey = p.category ?? 'Other';
    const emp = byCategory.get(catKey);
    const catMult = emp ? emp.shrunk_multiple : globalMedian;
    const compCount = emp ? emp.comp_count : 0;
    const rawMed = emp ? emp.raw_median : null;
    const prior = priorForCategory(p.category);
    const age = ageDays(snapshot.as_of, p.listed_at);
    const g = growthMultiplier(p.change_7d, model);
    const mm = maturityMultiplier(age, model);
    const bm = breadthMultiplier(p.chains, model);

    const effective = catMult * model.base_scale * prior.likelihood * g.mult * mm * bm;
    const implied = Math.max(1, Math.round(p.tvl_usd * effective));
    const watchlist = wlSet.has(p.slug);

    const flags: string[] = [];
    if (p.change_7d === null) flags.push('missing_growth');
    if (age === null) flags.push('missing_age');
    if (compCount === 0) flags.push('no_category_comps');
    if (prior.likelihood <= 0.35) flags.push('low_launch_prior');
    if (p.change_7d !== null && p.change_7d <= -10) flags.push('sharp_7d_outflow');

    const breakdown: RowModelBreakdown = {
      base_multiple: round4(catMult),
      category_multiple: round4(catMult),
      category_comp_count: compCount,
      category_raw_median: rawMed,
      launch_likelihood: prior.likelihood,
      growth_pct: p.change_7d,
      growth_clamped_pct: g.clamped,
      growth_multiplier: round4(g.mult),
      maturity_multiplier: round4(mm),
      breadth_multiplier: round4(bm),
      effective_multiple: round4(implied / p.tvl_usd),
      age_days: age,
    };

    const ev = computeEvidence(p, snapshot.floor_usd, compCount, age, prior.likelihood);
    const thesis = buildThesis(p, watchlist, breakdown, flags);
    const steps = farmSteps(p, age, prior.likelihood, flags).map(stepText);

    return { p, watchlist, implied, breakdown, ev, thesis, flags, steps };
  });

  scored.sort((a, b) => b.implied - a.implied || byCodeUnit(a.p.slug, b.p.slug));

  const board: BoardRow[] = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    watchlist: s.watchlist,
    age_days: s.breakdown.age_days,
    implied_value_usd: s.implied,
    implied_multiple: s.breakdown.effective_multiple,
    launch_likelihood: s.breakdown.launch_likelihood,
    confidence: s.ev.grade,
    evidence_score: s.ev.score,
    thesis: s.thesis,
    flags: s.flags,
    model: s.breakdown,
    farm_steps: s.steps,
  }));

  // Build empirical category summary table covering all categories present in board or live comps
  const allCats = new Set<string>();
  for (const r of board) allCats.add(r.category ?? 'Other');
  for (const c of byCategory.keys()) allCats.add(c);

  const empirical: EmpiricalCategoryStat[] = [...allCats]
    .map((cat) => {
      const emp = byCategory.get(cat);
      const prior = priorForCategory(cat);
      const boardInCat = board.filter((r) => (r.category ?? 'Other') === cat);
      return {
        category: cat,
        comp_count: emp ? emp.comp_count : 0,
        raw_median: emp ? emp.raw_median : null,
        shrunk_multiple: emp ? emp.shrunk_multiple : globalMedian,
        launch_likelihood: prior.likelihood,
        launch_tier: prior.tier,
        launch_rationale: prior.rationale,
        board_count: boardInCat.length,
        board_tvl_usd: boardInCat.reduce((sum, r) => sum + r.tvl_usd, 0),
        board_implied_usd: boardInCat.reduce((sum, r) => sum + r.implied_value_usd, 0),
      };
    })
    .sort((a, b) => b.board_implied_usd - a.board_implied_usd || b.comp_count - a.comp_count || byCodeUnit(a.category, b.category));

  return { board, live, globalMedian, empirical };
}

export function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    listed_at: row.listed_at,
    age_days: row.age_days,
    watchlist: row.watchlist,
    implied_value_usd: row.implied_value_usd,
    implied_multiple: row.implied_multiple,
    launch_likelihood: row.launch_likelihood,
    confidence: row.confidence,
    evidence_score: row.evidence_score,
    thesis: row.thesis,
    flags: row.flags,
    model: row.model,
    farm_steps: row.farm_steps,
  };
}

export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const { board, live, globalMedian, empirical } = buildBoard(snapshot, model);
  const early = board.filter((r) => !r.watchlist).length;
  const liveTotal = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  const top10Implied = board.slice(0, 10).reduce((sum, r) => sum + r.implied_value_usd, 0);
  const totalImplied = board.reduce((sum, r) => sum + r.implied_value_usd, 0);

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model: { ...model, base_multiple: globalMedian },
    model_version: MODEL_VERSION,
    total_protocols_scanned: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_total_size: liveTotal,
    live_size: live.length,
    top10_implied_usd: top10Implied,
    total_implied_usd: totalImplied,
    global_median_multiple: globalMedian,
    empirical_multiples: empirical,
    launch_priors: [...LAUNCH_PRIORS],
    rows: board.map(radarRow),
    live,
  };
  return { board, radar };
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `board has ${board.length} rows, outside 100..4000`;
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'board contains duplicate slugs';
  const snapSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  for (const r of board) if (!snapSlugs.has(r.slug)) return `unknown slug ${r.slug}`;
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has invalid implied value ${r.implied_value_usd}`;
    }
  }
  return null;
}

export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
