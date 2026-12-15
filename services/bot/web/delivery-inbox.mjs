import {useEffect, useRef, useState} from 'react';
import {api, useWorkbenchRead} from './workbench-data.mjs';
import {deliveryHash} from '../projects/delivery-destination.mjs';

const readEvent = 'opennova.delivery.read';
const focusEvent = 'opennova.delivery.focus';

// A repeat click on an already-open fragment must still reveal a folded result.
export function requestDeliveryFocus(target) {
  try { localStorage.setItem(focusEvent, JSON.stringify({...target, eventId: crypto.randomUUID()})); } catch {}
}

export function useDeliveryInbox(projectId) {
  const inbox = useWorkbenchRead('project-delivery-inbox');
  const [visible, setVisible] = useState(null);
  const acknowledged = useRef(new Set());
  useEffect(() => {
    const receive = event => {
      if (event.detail?.projectId === projectId && !document.hidden) setVisible(event.detail);
    };
    const sync = event => {
      if (event.key === readEvent) inbox.reload();
      if (event.key !== focusEvent || !event.newValue) return;
      try {
        const target = JSON.parse(event.newValue);
        if (location.hash === deliveryHash(target.projectId, target.deliveryId)) {
          window.dispatchEvent(new CustomEvent('opennova:focus-delivery', {detail: target}));
        }
      } catch {}
    };
    window.addEventListener('storage', sync);
    window.addEventListener('opennova:deliveries-visible', receive);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener('opennova:deliveries-visible', receive);
    };
  }, [projectId, inbox.reload]);

  // Only acknowledge the versions actually presented by the target window.
  const unread = inbox.value?.items?.find(item => item.projectId === projectId);
  const ids = unread && visible?.projectId === projectId
    ? visible.items.filter(item => item.createdAt > inbox.value.since && !acknowledged.current.has(item.id)).slice(0, 100).map(item => item.id) : [];
  const batch = JSON.stringify(ids);
  useEffect(() => {
    if (batch === '[]' || document.hidden) return;
    let active = true, timer;
    const acknowledge = async () => {
      if (!active || document.hidden) return;
      try {
        const ids = JSON.parse(batch);
        await api.call('project-delivery-seen', {projectId, ids});
        ids.forEach(id => acknowledged.current.add(id));
        try { localStorage.setItem(readEvent, crypto.randomUUID()); } catch {}
        if (active) inbox.reload();
      } catch { if (active) timer = setTimeout(acknowledge, 5000); }
    };
    void acknowledge();
    return () => { active = false; clearTimeout(timer); };
  }, [projectId, batch, inbox.reload]);
  return inbox.value?.items || [];
}
