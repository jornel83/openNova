// These are local workbench destinations. Navigation never accepts an arbitrary URL.
export const validWorkbenchId = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
export const validDeliveryId = value => validWorkbenchId(value) && value.startsWith('delivery-') && value.length > 9;

export function deliveryHash(projectId, deliveryId) {
  if (!validWorkbenchId(projectId) || !validDeliveryId(deliveryId)) return null;
  return '#/work/project/' + projectId + '/delivery/' + deliveryId;
}

export function validDesktopDestination(body) {
  const keys = Object.keys(body);
  if (!keys.length) return true;
  if (keys.length === 1) return validWorkbenchId(body.taskId);
  return keys.length === 2 && !!deliveryHash(body.projectId, body.deliveryId);
}
