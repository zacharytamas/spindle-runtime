export const contents = (messages: readonly { readonly content?: unknown }[]) => messages.map((m) => m.content)
