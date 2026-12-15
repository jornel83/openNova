// Re-read the project when enforcing a tool call. A draft from before migration
// or a resumed worker may still carry the previous project snapshot.
export function isFixedRecast(projects, owner) {
  if (!owner?.projectId) return false;
  const project = projects?.store?.get?.(owner.projectId) ?? owner.projectContext?.project;
  return project?.sceneId === 'film' && project.recastMode === 'fixed-template';
}

export function generatesCandidateImage(operation) {
  return operation === 'image_generate' || operation === 'gif_generate';
}
