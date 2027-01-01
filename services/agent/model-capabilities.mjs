// Keep this module browser-safe. Capabilities describe the selected route,
// not consent to read a file, capture the screen or enable thinking.
const flashModels = new Set(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']);
const existingVision = new Set(['chatgpt', 'google', 'openai', 'compatible']);

export function modelCapabilities(provider) {
  if (provider?.id === 'deepseek') {
    const vision = flashModels.has(provider.model);
    return {vision, thinking:vision || provider.model === 'deepseek-v4-pro'};
  }
  // The explicit thinking switch is independent of other providers' effort settings.
  return {vision:existingVision.has(provider?.id), thinking:false};
}
