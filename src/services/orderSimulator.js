import { EventEmitter } from 'node:events';
import { config } from '../config.js';

export const ORDER_LIFECYCLE = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(100);

const activeTimers = new Map();

/**
 * Starts advancing an order through the required lifecycle states:
 * PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
 */
export function startOrderSimulation(db, orderId, userId, stepMs = config.simulatorStepMs) {
  stopOrderSimulation(orderId);
  if (stepMs <= 0) return;

  const advance = () => {
    try {
      const order = db.prepare('SELECT id, user_id, status FROM orders WHERE id = ?').get(orderId);
      if (!order || order.status === 'CANCELLED' || order.status === 'DELIVERED') {
        stopOrderSimulation(orderId);
        return;
      }

      const idx = ORDER_LIFECYCLE.indexOf(order.status);
      if (idx === -1 || idx >= ORDER_LIFECYCLE.length - 1) {
        stopOrderSimulation(orderId);
        return;
      }

      const nextStatus = ORDER_LIFECYCLE[idx + 1];
      db.prepare(`UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(
        nextStatus,
        orderId
      );

      orderEvents.emit(`user:${userId}`, {
        type: 'order_status',
        order_id: orderId,
        status: nextStatus,
        timestamp: new Date().toISOString(),
      });

      if (nextStatus !== 'DELIVERED') {
        const timer = setTimeout(advance, stepMs);
        timer.unref?.();
        activeTimers.set(orderId, timer);
      } else {
        stopOrderSimulation(orderId);
      }
    } catch {
      stopOrderSimulation(orderId);
    }
  };

  const timer = setTimeout(advance, stepMs);
  timer.unref?.();
  activeTimers.set(orderId, timer);
}

export function stopOrderSimulation(orderId) {
  const timer = activeTimers.get(orderId);
  if (timer) {
    clearTimeout(timer);
    activeTimers.delete(orderId);
  }
}

export function stopAllSimulations() {
  for (const timer of activeTimers.values()) {
    clearTimeout(timer);
  }
  activeTimers.clear();
}
