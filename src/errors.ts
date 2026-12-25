export class InputError extends Error {
  override readonly name = "InputError";
}

// Toolchain runtime failure (spawn, port), not a user input error.
export class ToolchainError extends Error {
  override readonly name = "ToolchainError";
}
