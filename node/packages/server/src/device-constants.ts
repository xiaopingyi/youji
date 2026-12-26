/** 设备相关常量独立存放，避免 app.ts 与 routes/device-access.ts 之间循环依赖。 */

/** 设备凭证的 cookie 名。HttpOnly，JS 读不到。 */
export const DEVICE_COOKIE = 'youji_device'

export type DeviceRole = 'admin' | 'operator' | 'viewer'

/** 角色权限等级，数字越大权限越高。 */
const ROLE_RANK: Record<DeviceRole, number> = { viewer: 1, operator: 2, admin: 3 }

export function roleAtLeast(role: DeviceRole, required: DeviceRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[required]
}
