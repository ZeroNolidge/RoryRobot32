// More than one Rory on one server. Each robot has its own device token (on its
// SD card), its own parent-portal password and its own settings/memories.
//
//   The first robot: RORY_DEVICE_TOKEN + PARENT_PASSWORD secrets (id "main").
//   More robots: a RORY_ROBOTS secret holding JSON, e.g.
//     [{"id":"ava","token":"<long random password>","parentPassword":"<her parents' password>"}]
import { safeEqual } from "./util";

export interface Robot {
  id: string; // short name, a-z 0-9 and -
  token: string;
  parentPassword?: string;
}

export interface RobotEnv {
  RORY_DEVICE_TOKEN?: string;
  PARENT_PASSWORD?: string;
  RORY_ROBOTS?: string;
}

export function robots(env: RobotEnv): Robot[] {
  const list: Robot[] = [];
  if (env.RORY_DEVICE_TOKEN) list.push({ id: "main", token: env.RORY_DEVICE_TOKEN, parentPassword: env.PARENT_PASSWORD });
  if (env.RORY_ROBOTS) {
    try {
      const extra = JSON.parse(env.RORY_ROBOTS);
      for (const r of Array.isArray(extra) ? extra : []) {
        const id = String(r?.id ?? "").toLowerCase();
        const token = String(r?.token ?? "");
        if (!/^[a-z0-9-]{1,30}$/.test(id) || id === "main" || token.length < 16) continue;
        if (list.some((x) => x.id === id || x.token === token)) continue;
        list.push({ id, token, parentPassword: r?.parentPassword ? String(r.parentPassword) : undefined });
      }
    } catch {
      console.error("RORY_ROBOTS is not valid JSON");
    }
  }
  return list;
}

/** Which robot is this request from? (compares the device token) */
export function robotForToken(env: RobotEnv, token: string): Robot | undefined {
  if (!token) return undefined;
  return robots(env).find((r) => safeEqual(token, r.token));
}

/** KV key for one robot's data (the first robot keeps the original key names). */
export const kvKey = (id: string, key: string) => (id === "main" ? key : `${id}:${key}`);
