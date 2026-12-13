export async function finalizeProviderPack({
  payload,
  temporaryRoot,
  outputRoot,
  profiles,
  smokeKimiProviderPack,
  smokeAntigravityProviderPack,
  removeOutput,
  publishOutput,
  writeOutput,
}) {
  if (payload.providers?.kimi && profiles.profiles.kimi.qualificationStatus !== "pending") {
    const smoke = await smokeKimiProviderPack(temporaryRoot);
    writeOutput(`${JSON.stringify(smoke)}\n`);
  }
  if (payload.providers?.antigravity || payload.candidateProviders?.antigravity) {
    const smoke = await smokeAntigravityProviderPack(temporaryRoot);
    writeOutput(`${JSON.stringify(smoke)}\n`);
  }

  removeOutput(outputRoot, { recursive: true, force: true });
  publishOutput(temporaryRoot, outputRoot);
  writeOutput(`${outputRoot}\n`);
}
