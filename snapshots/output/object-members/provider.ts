// language TypeScript
// < definition object-members 1.0.0 `provider.ts`/

const metrics = {
//    ^^^^^^^ definition object-members 1.0.0 `provider.ts`/metrics.
  increment(value: string) {
//^^^^^^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral16:increment().
//          ^^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral16:increment().(value)
    return value.length
//         ^^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral16:increment().(value)
//               ^^^^^^ reference typescript 6.0.3 lib/`lib.es5.d.ts`/String#length.
  },
}
export default metrics
//             ^^^^^^^ reference object-members 1.0.0 `provider.ts`/metrics.

export const named = {
//           ^^^^^ definition object-members 1.0.0 `provider.ts`/named.
  distribution(value: number) {
//^^^^^^^^^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral123:distribution().
//             ^^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral123:distribution().(value)
    return value + 1
//         ^^^^^ reference object-members 1.0.0 `provider.ts`/objectLiteral123:distribution().(value)
  },
  arrow: () => 1,
//^^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral123:arrow.
  nested: {
//^^^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral123:nested.
    send() {
//  ^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral211:send().
      return 2
    },
  },
}

export const other = {
//           ^^^^^ definition object-members 1.0.0 `provider.ts`/other.
  send() {
//^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral277:send().
    return 3
  },
}

export function makeClient() {
//              ^^^^^^^^^^ definition object-members 1.0.0 `provider.ts`/makeClient().
  return {
    send() {
//  ^^^^ definition object-members 1.0.0 `provider.ts`/objectLiteral351:send().
      return 4
    },
  }
}

