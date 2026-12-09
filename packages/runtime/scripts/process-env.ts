// A test changes one variable of its own process through tooling, because only tooling and the platform folder may use
// the process global. restore puts back what the variable held when this was called.
export const processVariable = (name: string) => {
  const saved = process.env[name]
  return {
    set: (value: string) => {
      process.env[name] = value
    },
    restore: () => {
      if (saved === undefined) {
        Reflect.deleteProperty(process.env, name)
      } else {
        process.env[name] = saved
      }
    },
  }
}
