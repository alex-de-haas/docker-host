/** Models and reasoning effort can change while the provider keeps the native thread. */
export function sameExecutorRole(previousInstructions: string | undefined, previousSkills: readonly string[] | undefined,
  nextInstructions: string | undefined, nextSkills: readonly string[] | undefined): boolean {
  const previous = new Set(previousSkills), next = new Set(nextSkills);
  return (previousInstructions?.trim() ?? "") === (nextInstructions?.trim() ?? "")
    && previous.size === next.size && [...previous].every(skill => next.has(skill));
}
