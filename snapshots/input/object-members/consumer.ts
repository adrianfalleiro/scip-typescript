import metrics, { makeClient, named, other } from './provider'

const unrelated = { arrow: () => 0 }

export function record() {
  return [
    metrics.increment('x'),
    named.distribution(1),
    named.arrow(),
    named.nested.send(),
    other.send(),
    makeClient().send(),
    unrelated.arrow(),
  ]
}
