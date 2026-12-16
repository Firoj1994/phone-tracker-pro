// Server-sent events hub: pushes "something changed" to open dashboards immediately.
export class Bus {
  constructor() {
    this.clients = new Map(); // userId -> Set<res>
    this.heartbeat = setInterval(() => {
      for (const set of this.clients.values()) for (const res of set) res.write(': ping\n\n');
    }, 20_000);
    this.heartbeat.unref?.();
  }
  subscribe(userId, res) {
    if (!this.clients.has(userId)) this.clients.set(userId, new Set());
    this.clients.get(userId).add(res);
    res.on('close', () => {
      const set = this.clients.get(userId);
      set?.delete(res);
      if (set && set.size === 0) this.clients.delete(userId);
    });
  }
  emit(userId, payload) {
    const set = this.clients.get(userId);
    if (!set) return;
    const data = `event: update\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of set) res.write(data);
  }
  close() {
    clearInterval(this.heartbeat);
    for (const set of this.clients.values()) for (const res of set) res.end();
    this.clients.clear();
  }
}
