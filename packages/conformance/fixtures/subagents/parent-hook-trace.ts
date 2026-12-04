import type { HookExecutionSource, ThreadState } from "@standardagents/spec"

export const recordParentHook = async (
  state: ThreadState,
  id: string,
  position: string,
  source: HookExecutionSource,
) => {
  const log = await state.getValue("parent_hook_trace")
  await state.setValue("parent_hook_trace", [...(Array.isArray(log) ? log : []), { id, position, source }])
}
