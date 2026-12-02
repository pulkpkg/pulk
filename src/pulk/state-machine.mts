/**
 * Create an explicit state machine guarded by a transition table.
 *
 * @template {string} S
 *
 * @param {S} initialState
 * @param {Readonly<Record<S, readonly S[]>>} transitions
 *
 * @returns {{
 *   current: () => S
 *   canTransition: (nextState: S) => boolean
 *   transition: (nextState: S) => boolean
 * }}
 */
export function createStateMachine<S extends string>(
  initialState: S,
  transitions: Readonly<Record<S, readonly S[]>>,
): Readonly<{
  current: () => S
  canTransition: (nextState: S) => boolean
  transition: (nextState: S) => boolean
}> {
  let state = initialState
  return Object.freeze({
    current: () => state,
    canTransition(nextState: S) {
      return transitions[state]?.includes(nextState) ?? false
    },
    transition(nextState: S) {
      if (!transitions[state]?.includes(nextState)) {
        return false
      }
      state = nextState
      return true
    },
  })
}
