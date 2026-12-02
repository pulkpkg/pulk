/**
 * @file Composed extended rule table and concrete-win metadata for Passes
 *   12–61 (Loops 221–1,220), keeping `source-invariants-rules.mts` and
 *   `scorecard.mts` modular and under 500 lines.
 */

import {
  PASS12_SOURCE_INVARIANT_RULES,
  PASS12_SOURCE_INVARIANT_WINS,
} from './pass12.mts'
import type { Pass12SourceInvariantRuleId } from './pass12.mts'
import {
  PASS13_SOURCE_INVARIANT_RULES,
  PASS13_SOURCE_INVARIANT_WINS,
} from './pass13.mts'
import type { Pass13SourceInvariantRuleId } from './pass13.mts'
import {
  PASS14_SOURCE_INVARIANT_RULES,
  PASS14_SOURCE_INVARIANT_WINS,
} from './pass14.mts'
import type { Pass14SourceInvariantRuleId } from './pass14.mts'
import {
  PASS15_SOURCE_INVARIANT_RULES,
  PASS15_SOURCE_INVARIANT_WINS,
} from './pass15.mts'
import type { Pass15SourceInvariantRuleId } from './pass15.mts'
import {
  PASS16_SOURCE_INVARIANT_RULES,
  PASS16_SOURCE_INVARIANT_WINS,
} from './pass16.mts'
import type { Pass16SourceInvariantRuleId } from './pass16.mts'
import {
  PASS17_SOURCE_INVARIANT_RULES,
  PASS17_SOURCE_INVARIANT_WINS,
} from './pass17.mts'
import type { Pass17SourceInvariantRuleId } from './pass17.mts'
import {
  PASS18_SOURCE_INVARIANT_RULES,
  PASS18_SOURCE_INVARIANT_WINS,
} from './pass18.mts'
import type { Pass18SourceInvariantRuleId } from './pass18.mts'
import {
  PASS19_SOURCE_INVARIANT_RULES,
  PASS19_SOURCE_INVARIANT_WINS,
} from './pass19.mts'
import type { Pass19SourceInvariantRuleId } from './pass19.mts'
import {
  PASS20_SOURCE_INVARIANT_RULES,
  PASS20_SOURCE_INVARIANT_WINS,
} from './pass20.mts'
import type { Pass20SourceInvariantRuleId } from './pass20.mts'
import {
  PASS21_SOURCE_INVARIANT_RULES,
  PASS21_SOURCE_INVARIANT_WINS,
} from './pass21.mts'
import type { Pass21SourceInvariantRuleId } from './pass21.mts'
import {
  PASS22_SOURCE_INVARIANT_RULES,
  PASS22_SOURCE_INVARIANT_WINS,
} from './pass22.mts'
import type { Pass22SourceInvariantRuleId } from './pass22.mts'
import {
  PASS23_SOURCE_INVARIANT_RULES,
  PASS23_SOURCE_INVARIANT_WINS,
} from './pass23.mts'
import type { Pass23SourceInvariantRuleId } from './pass23.mts'
import {
  PASS24_SOURCE_INVARIANT_RULES,
  PASS24_SOURCE_INVARIANT_WINS,
} from './pass24.mts'
import type { Pass24SourceInvariantRuleId } from './pass24.mts'
import {
  PASS25_SOURCE_INVARIANT_RULES,
  PASS25_SOURCE_INVARIANT_WINS,
} from './pass25.mts'
import type { Pass25SourceInvariantRuleId } from './pass25.mts'
import {
  PASS26_SOURCE_INVARIANT_RULES,
  PASS26_SOURCE_INVARIANT_WINS,
} from './pass26.mts'
import type { Pass26SourceInvariantRuleId } from './pass26.mts'
import {
  PASS27_SOURCE_INVARIANT_RULES,
  PASS27_SOURCE_INVARIANT_WINS,
} from './pass27.mts'
import type { Pass27SourceInvariantRuleId } from './pass27.mts'
import {
  PASS28_SOURCE_INVARIANT_RULES,
  PASS28_SOURCE_INVARIANT_WINS,
} from './pass28.mts'
import type { Pass28SourceInvariantRuleId } from './pass28.mts'
import {
  PASS29_SOURCE_INVARIANT_RULES,
  PASS29_SOURCE_INVARIANT_WINS,
} from './pass29.mts'
import type { Pass29SourceInvariantRuleId } from './pass29.mts'
import {
  PASS30_SOURCE_INVARIANT_RULES,
  PASS30_SOURCE_INVARIANT_WINS,
} from './pass30.mts'
import type { Pass30SourceInvariantRuleId } from './pass30.mts'
import {
  PASS31_SOURCE_INVARIANT_RULES,
  PASS31_SOURCE_INVARIANT_WINS,
} from './pass31.mts'
import type { Pass31SourceInvariantRuleId } from './pass31.mts'
import {
  PASS32_SOURCE_INVARIANT_RULES,
  PASS32_SOURCE_INVARIANT_WINS,
} from './pass32.mts'
import type { Pass32SourceInvariantRuleId } from './pass32.mts'
import {
  PASS33_SOURCE_INVARIANT_RULES,
  PASS33_SOURCE_INVARIANT_WINS,
} from './pass33.mts'
import type { Pass33SourceInvariantRuleId } from './pass33.mts'
import {
  PASS34_SOURCE_INVARIANT_RULES,
  PASS34_SOURCE_INVARIANT_WINS,
} from './pass34.mts'
import type { Pass34SourceInvariantRuleId } from './pass34.mts'
import {
  PASS35_SOURCE_INVARIANT_RULES,
  PASS35_SOURCE_INVARIANT_WINS,
} from './pass35.mts'
import type { Pass35SourceInvariantRuleId } from './pass35.mts'
import {
  PASS36_SOURCE_INVARIANT_RULES,
  PASS36_SOURCE_INVARIANT_WINS,
} from './pass36.mts'
import type { Pass36SourceInvariantRuleId } from './pass36.mts'
import {
  PASS37_SOURCE_INVARIANT_RULES,
  PASS37_SOURCE_INVARIANT_WINS,
} from './pass37.mts'
import type { Pass37SourceInvariantRuleId } from './pass37.mts'
import {
  PASS38_SOURCE_INVARIANT_RULES,
  PASS38_SOURCE_INVARIANT_WINS,
} from './pass38.mts'
import type { Pass38SourceInvariantRuleId } from './pass38.mts'
import {
  PASS39_SOURCE_INVARIANT_RULES,
  PASS39_SOURCE_INVARIANT_WINS,
} from './pass39.mts'
import type { Pass39SourceInvariantRuleId } from './pass39.mts'
import {
  PASS40_SOURCE_INVARIANT_RULES,
  PASS40_SOURCE_INVARIANT_WINS,
} from './pass40.mts'
import type { Pass40SourceInvariantRuleId } from './pass40.mts'
import {
  PASS41_SOURCE_INVARIANT_RULES,
  PASS41_SOURCE_INVARIANT_WINS,
} from './pass41.mts'
import type { Pass41SourceInvariantRuleId } from './pass41.mts'
import {
  PASS42_SOURCE_INVARIANT_RULES,
  PASS42_SOURCE_INVARIANT_WINS,
} from './pass42.mts'
import type { Pass42SourceInvariantRuleId } from './pass42.mts'
import {
  PASS43_SOURCE_INVARIANT_RULES,
  PASS43_SOURCE_INVARIANT_WINS,
} from './pass43.mts'
import type { Pass43SourceInvariantRuleId } from './pass43.mts'
import {
  PASS44_SOURCE_INVARIANT_RULES,
  PASS44_SOURCE_INVARIANT_WINS,
} from './pass44.mts'
import type { Pass44SourceInvariantRuleId } from './pass44.mts'
import {
  PASS45_SOURCE_INVARIANT_RULES,
  PASS45_SOURCE_INVARIANT_WINS,
} from './pass45.mts'
import type { Pass45SourceInvariantRuleId } from './pass45.mts'
import {
  PASS46_SOURCE_INVARIANT_RULES,
  PASS46_SOURCE_INVARIANT_WINS,
} from './pass46.mts'
import type { Pass46SourceInvariantRuleId } from './pass46.mts'
import {
  PASS47_SOURCE_INVARIANT_RULES,
  PASS47_SOURCE_INVARIANT_WINS,
} from './pass47.mts'
import type { Pass47SourceInvariantRuleId } from './pass47.mts'
import {
  PASS48_SOURCE_INVARIANT_RULES,
  PASS48_SOURCE_INVARIANT_WINS,
} from './pass48.mts'
import type { Pass48SourceInvariantRuleId } from './pass48.mts'
import {
  PASS49_SOURCE_INVARIANT_RULES,
  PASS49_SOURCE_INVARIANT_WINS,
} from './pass49.mts'
import type { Pass49SourceInvariantRuleId } from './pass49.mts'
import {
  PASS50_SOURCE_INVARIANT_RULES,
  PASS50_SOURCE_INVARIANT_WINS,
} from './pass50.mts'
import type { Pass50SourceInvariantRuleId } from './pass50.mts'
import {
  PASS51_SOURCE_INVARIANT_RULES,
  PASS51_SOURCE_INVARIANT_WINS,
} from './pass51.mts'
import type { Pass51SourceInvariantRuleId } from './pass51.mts'
import {
  PASS52_SOURCE_INVARIANT_RULES,
  PASS52_SOURCE_INVARIANT_WINS,
} from './pass52.mts'
import type { Pass52SourceInvariantRuleId } from './pass52.mts'
import {
  PASS53_SOURCE_INVARIANT_RULES,
  PASS53_SOURCE_INVARIANT_WINS,
} from './pass53.mts'
import type { Pass53SourceInvariantRuleId } from './pass53.mts'
import {
  PASS54_SOURCE_INVARIANT_RULES,
  PASS54_SOURCE_INVARIANT_WINS,
} from './pass54.mts'
import type { Pass54SourceInvariantRuleId } from './pass54.mts'
import {
  PASS55_SOURCE_INVARIANT_RULES,
  PASS55_SOURCE_INVARIANT_WINS,
} from './pass55.mts'
import type { Pass55SourceInvariantRuleId } from './pass55.mts'
import {
  PASS56_SOURCE_INVARIANT_RULES,
  PASS56_SOURCE_INVARIANT_WINS,
} from './pass56.mts'
import type { Pass56SourceInvariantRuleId } from './pass56.mts'
import {
  PASS57_SOURCE_INVARIANT_RULES,
  PASS57_SOURCE_INVARIANT_WINS,
} from './pass57.mts'
import type { Pass57SourceInvariantRuleId } from './pass57.mts'
import {
  PASS58_SOURCE_INVARIANT_RULES,
  PASS58_SOURCE_INVARIANT_WINS,
} from './pass58.mts'
import type { Pass58SourceInvariantRuleId } from './pass58.mts'
import {
  PASS59_SOURCE_INVARIANT_RULES,
  PASS59_SOURCE_INVARIANT_WINS,
} from './pass59.mts'
import type { Pass59SourceInvariantRuleId } from './pass59.mts'
import {
  PASS60_SOURCE_INVARIANT_RULES,
  PASS60_SOURCE_INVARIANT_WINS,
} from './pass60.mts'
import type { Pass60SourceInvariantRuleId } from './pass60.mts'
import {
  PASS61_SOURCE_INVARIANT_RULES,
  PASS61_SOURCE_INVARIANT_WINS,
} from './pass61.mts'
import type { Pass61SourceInvariantRuleId } from './pass61.mts'

export type ExtendedSourceInvariantRuleId =
  | Pass12SourceInvariantRuleId
  | Pass13SourceInvariantRuleId
  | Pass14SourceInvariantRuleId
  | Pass15SourceInvariantRuleId
  | Pass16SourceInvariantRuleId
  | Pass17SourceInvariantRuleId
  | Pass18SourceInvariantRuleId
  | Pass19SourceInvariantRuleId
  | Pass20SourceInvariantRuleId
  | Pass21SourceInvariantRuleId
  | Pass22SourceInvariantRuleId
  | Pass23SourceInvariantRuleId
  | Pass24SourceInvariantRuleId
  | Pass25SourceInvariantRuleId
  | Pass26SourceInvariantRuleId
  | Pass27SourceInvariantRuleId
  | Pass28SourceInvariantRuleId
  | Pass29SourceInvariantRuleId
  | Pass30SourceInvariantRuleId
  | Pass31SourceInvariantRuleId
  | Pass32SourceInvariantRuleId
  | Pass33SourceInvariantRuleId
  | Pass34SourceInvariantRuleId
  | Pass35SourceInvariantRuleId
  | Pass36SourceInvariantRuleId
  | Pass37SourceInvariantRuleId
  | Pass38SourceInvariantRuleId
  | Pass39SourceInvariantRuleId
  | Pass40SourceInvariantRuleId
  | Pass41SourceInvariantRuleId
  | Pass42SourceInvariantRuleId
  | Pass43SourceInvariantRuleId
  | Pass44SourceInvariantRuleId
  | Pass45SourceInvariantRuleId
  | Pass46SourceInvariantRuleId
  | Pass47SourceInvariantRuleId
  | Pass48SourceInvariantRuleId
  | Pass49SourceInvariantRuleId
  | Pass50SourceInvariantRuleId
  | Pass51SourceInvariantRuleId
  | Pass52SourceInvariantRuleId
  | Pass53SourceInvariantRuleId
  | Pass54SourceInvariantRuleId
  | Pass55SourceInvariantRuleId
  | Pass56SourceInvariantRuleId
  | Pass57SourceInvariantRuleId
  | Pass58SourceInvariantRuleId
  | Pass59SourceInvariantRuleId
  | Pass60SourceInvariantRuleId
  | Pass61SourceInvariantRuleId

export const EXTENDED_SOURCE_INVARIANT_RULES = [
  ...PASS12_SOURCE_INVARIANT_RULES,
  ...PASS13_SOURCE_INVARIANT_RULES,
  ...PASS14_SOURCE_INVARIANT_RULES,
  ...PASS15_SOURCE_INVARIANT_RULES,
  ...PASS16_SOURCE_INVARIANT_RULES,
  ...PASS17_SOURCE_INVARIANT_RULES,
  ...PASS18_SOURCE_INVARIANT_RULES,
  ...PASS19_SOURCE_INVARIANT_RULES,
  ...PASS20_SOURCE_INVARIANT_RULES,
  ...PASS21_SOURCE_INVARIANT_RULES,
  ...PASS22_SOURCE_INVARIANT_RULES,
  ...PASS23_SOURCE_INVARIANT_RULES,
  ...PASS24_SOURCE_INVARIANT_RULES,
  ...PASS25_SOURCE_INVARIANT_RULES,
  ...PASS26_SOURCE_INVARIANT_RULES,
  ...PASS27_SOURCE_INVARIANT_RULES,
  ...PASS28_SOURCE_INVARIANT_RULES,
  ...PASS29_SOURCE_INVARIANT_RULES,
  ...PASS30_SOURCE_INVARIANT_RULES,
  ...PASS31_SOURCE_INVARIANT_RULES,
  ...PASS32_SOURCE_INVARIANT_RULES,
  ...PASS33_SOURCE_INVARIANT_RULES,
  ...PASS34_SOURCE_INVARIANT_RULES,
  ...PASS35_SOURCE_INVARIANT_RULES,
  ...PASS36_SOURCE_INVARIANT_RULES,
  ...PASS37_SOURCE_INVARIANT_RULES,
  ...PASS38_SOURCE_INVARIANT_RULES,
  ...PASS39_SOURCE_INVARIANT_RULES,
  ...PASS40_SOURCE_INVARIANT_RULES,
  ...PASS41_SOURCE_INVARIANT_RULES,
  ...PASS42_SOURCE_INVARIANT_RULES,
  ...PASS43_SOURCE_INVARIANT_RULES,
  ...PASS44_SOURCE_INVARIANT_RULES,
  ...PASS45_SOURCE_INVARIANT_RULES,
  ...PASS46_SOURCE_INVARIANT_RULES,
  ...PASS47_SOURCE_INVARIANT_RULES,
  ...PASS48_SOURCE_INVARIANT_RULES,
  ...PASS49_SOURCE_INVARIANT_RULES,
  ...PASS50_SOURCE_INVARIANT_RULES,
  ...PASS51_SOURCE_INVARIANT_RULES,
  ...PASS52_SOURCE_INVARIANT_RULES,
  ...PASS53_SOURCE_INVARIANT_RULES,
  ...PASS54_SOURCE_INVARIANT_RULES,
  ...PASS55_SOURCE_INVARIANT_RULES,
  ...PASS56_SOURCE_INVARIANT_RULES,
  ...PASS57_SOURCE_INVARIANT_RULES,
  ...PASS58_SOURCE_INVARIANT_RULES,
  ...PASS59_SOURCE_INVARIANT_RULES,
  ...PASS60_SOURCE_INVARIANT_RULES,
  ...PASS61_SOURCE_INVARIANT_RULES,
] as const

export const EXTENDED_SOURCE_INVARIANT_WINS: Readonly<
  Record<ExtendedSourceInvariantRuleId, string>
> = Object.freeze({
  ...PASS12_SOURCE_INVARIANT_WINS,
  ...PASS13_SOURCE_INVARIANT_WINS,
  ...PASS14_SOURCE_INVARIANT_WINS,
  ...PASS15_SOURCE_INVARIANT_WINS,
  ...PASS16_SOURCE_INVARIANT_WINS,
  ...PASS17_SOURCE_INVARIANT_WINS,
  ...PASS18_SOURCE_INVARIANT_WINS,
  ...PASS19_SOURCE_INVARIANT_WINS,
  ...PASS20_SOURCE_INVARIANT_WINS,
  ...PASS21_SOURCE_INVARIANT_WINS,
  ...PASS22_SOURCE_INVARIANT_WINS,
  ...PASS23_SOURCE_INVARIANT_WINS,
  ...PASS24_SOURCE_INVARIANT_WINS,
  ...PASS25_SOURCE_INVARIANT_WINS,
  ...PASS26_SOURCE_INVARIANT_WINS,
  ...PASS27_SOURCE_INVARIANT_WINS,
  ...PASS28_SOURCE_INVARIANT_WINS,
  ...PASS29_SOURCE_INVARIANT_WINS,
  ...PASS30_SOURCE_INVARIANT_WINS,
  ...PASS31_SOURCE_INVARIANT_WINS,
  ...PASS32_SOURCE_INVARIANT_WINS,
  ...PASS33_SOURCE_INVARIANT_WINS,
  ...PASS34_SOURCE_INVARIANT_WINS,
  ...PASS35_SOURCE_INVARIANT_WINS,
  ...PASS36_SOURCE_INVARIANT_WINS,
  ...PASS37_SOURCE_INVARIANT_WINS,
  ...PASS38_SOURCE_INVARIANT_WINS,
  ...PASS39_SOURCE_INVARIANT_WINS,
  ...PASS40_SOURCE_INVARIANT_WINS,
  ...PASS41_SOURCE_INVARIANT_WINS,
  ...PASS42_SOURCE_INVARIANT_WINS,
  ...PASS43_SOURCE_INVARIANT_WINS,
  ...PASS44_SOURCE_INVARIANT_WINS,
  ...PASS45_SOURCE_INVARIANT_WINS,
  ...PASS46_SOURCE_INVARIANT_WINS,
  ...PASS47_SOURCE_INVARIANT_WINS,
  ...PASS48_SOURCE_INVARIANT_WINS,
  ...PASS49_SOURCE_INVARIANT_WINS,
  ...PASS50_SOURCE_INVARIANT_WINS,
  ...PASS51_SOURCE_INVARIANT_WINS,
  ...PASS52_SOURCE_INVARIANT_WINS,
  ...PASS53_SOURCE_INVARIANT_WINS,
  ...PASS54_SOURCE_INVARIANT_WINS,
  ...PASS55_SOURCE_INVARIANT_WINS,
  ...PASS56_SOURCE_INVARIANT_WINS,
  ...PASS57_SOURCE_INVARIANT_WINS,
  ...PASS58_SOURCE_INVARIANT_WINS,
  ...PASS59_SOURCE_INVARIANT_WINS,
  ...PASS60_SOURCE_INVARIANT_WINS,
  ...PASS61_SOURCE_INVARIANT_WINS,
})
