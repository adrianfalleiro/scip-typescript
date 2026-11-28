const metrics = {
  increment(value: string) {
    return value.length
  },
}
export default metrics

export const named = {
  distribution(value: number) {
    return value + 1
  },
  arrow: () => 1,
  nested: {
    send() {
      return 2
    },
  },
}

export const other = {
  send() {
    return 3
  },
}

export function makeClient() {
  return {
    send() {
      return 4
    },
  }
}
