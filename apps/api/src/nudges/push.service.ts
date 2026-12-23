import { Inject, Injectable } from '@nestjs/common';
import webpush from 'web-push';
import { type Env, ENV } from '../config/env.js';
import { Logger } from '../logger/logger.js';

export interface PushDevice {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** What a push carries: the service worker shows title and body, and opens url when it is tapped. */
export interface PushMessage {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

/**
 * Sends browser push notifications (Web Push with VAPID keys). Without keys it is off: nothing is sent and the app
 * does not offer to turn notifications on.
 */
@Injectable()
export class PushService {
  /** replaced in tests, so no request leaves the machine */
  static send: typeof webpush.sendNotification = (...a) => webpush.sendNotification(...a);

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  get enabled(): boolean {
    return !!(this.env.VAPID_PUBLIC_KEY && this.env.VAPID_PRIVATE_KEY);
  }

  get publicKey(): string | null {
    return this.enabled ? this.env.VAPID_PUBLIC_KEY! : null;
  }

  /**
   * Sends one message to each device. Returns the devices it reached, and the ones the push service says no
   * longer exist (the person turned notifications off or the browser dropped them), for the caller to forget.
   */
  async sendTo(
    devices: PushDevice[],
    msg: PushMessage,
  ): Promise<{ reached: string[]; gone: string[] }> {
    const out = { reached: [] as string[], gone: [] as string[] };
    if (!this.enabled || devices.length === 0) return out;
    const payload = JSON.stringify(msg);
    for (const d of devices) {
      try {
        await PushService.send(
          { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
          payload,
          {
            TTL: 12 * 3600, // a phone that is off for the day gets it when it is back, not days later
            urgency: 'normal',
            vapidDetails: {
              subject: this.env.VAPID_SUBJECT,
              publicKey: this.env.VAPID_PUBLIC_KEY!,
              privateKey: this.env.VAPID_PRIVATE_KEY!,
            },
          },
        );
        out.reached.push(d.id);
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) out.gone.push(d.id);
        else this.log.warn({ err, status }, 'push notification not delivered');
      }
    }
    return out;
  }
}
