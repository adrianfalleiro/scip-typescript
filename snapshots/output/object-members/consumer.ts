// language TypeScript
// < definition object-members 1.0.0 `consumer.ts`/

import metrics, { makeClient, named, other } from './provider'
//     ^^^^^^^ reference object-members 1.0.0 `provider.ts`/metrics.
//                ^^^^^^^^^^ reference object-members 1.0.0 `provider.ts`/makeClient().
//                            ^^^^^ reference object-members 1.0.0 `provider.ts`/named.
//                                   ^^^^^ reference object-members 1.0.0 `provider.ts`/other.
//                                                ^^^^^^^^^^^^ reference object-members 1.0.0 `provider.ts`/

const unrelated = { arrow: () => 0 }
//    ^^^^^^^^^ definition object-members 1.0.0 `consumer.ts`/unrelated.
//                  ^^^^^ definition object-members 1.0.0 `consumer.ts`/objectLiteral82:arrow.

export function record() {
//              ^^^^^^ definition object-members 1.0.0 `consumer.ts`/record().
  return [
    metrics.increment('x'),
//  ^^^^^^^ reference object-members 1.0.0 `provider.ts`/metrics.
//          ^^^^^^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral16:increment().
    named.distribution(1),
//  ^^^^^ reference object-members 1.0.0 `provider.ts`/named.
//        ^^^^^^^^^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral123:distribution().
    named.arrow(),
//  ^^^^^ reference object-members 1.0.0 `provider.ts`/named.
//        ^^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral123:arrow.
    named.nested.send(),
//  ^^^^^ reference object-members 1.0.0 `provider.ts`/named.
//        ^^^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral123:nested.
//               ^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral211:send().
    other.send(),
//  ^^^^^ reference object-members 1.0.0 `provider.ts`/other.
//        ^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral277:send().
    makeClient().send(),
//  ^^^^^^^^^^ reference object-members 1.0.0 `provider.ts`/makeClient().
//               ^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral351:send().
    unrelated.arrow(),
//  ^^^^^^^^^ reference object-members 1.0.0 `consumer.ts`/unrelated.
//            ^^^^^ reference object-members 1.0.0 `consumer.ts`/objectLiteral82:arrow.
  ]
}

