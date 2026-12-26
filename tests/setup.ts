// Tests must behave the same on every machine: a developer's real API key or
// data directory must never leak into them.
for (const name of [
  'OPENAI_API_KEY',
  'STORAGE_BASE_PATH',
  'INFINITE_CONTEXT_BASE_PATH',
  'INFINITE_CONTEXT_EMBEDDING_MODEL',
  'INFINITE_CONTEXT_LLM_MODEL',
]) {
  delete process.env[name];
}
