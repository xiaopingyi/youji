import { z } from 'zod'

import { GENERATED_BRIDGED_BODY_SCHEMAS } from './bridged-body-schemas.generated'

/**
 * 桥接写路由的逐字段校验（只列服务层明确要求必填的字段）。
 *
 * 未列出的桥接端点只做契约级校验（路径参数非空 + JSON body 为对象），
 * 业务校验仍由 Application Service 负责并返回 422。
 */
const MANUAL_BRIDGED_BODY_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'sessions.messages.edit': z
    .object({ content: z.string().trim().min(1, '消息内容不能为空') })
    .passthrough(),
  'workspaces.context.search.create': z
    .object({ query: z.string().trim().min(1, '检索关键词不能为空') })
    .passthrough(),
  'settings.command-policy.test': z
    .object({ command: z.string().trim().min(1, 'command 不能为空') })
    .passthrough(),
  'settings.servers.recordings.create': z
    .object({ command: z.string().trim().min(1, 'command 不能为空') })
    .passthrough(),
  'settings.ssh-config.import': z
    .object({ aliases: z.array(z.string().min(1)).min(1, '请选择要导入的 SSH 主机') })
    .passthrough(),
  'settings.model-imports.import': z
    .object({ ids: z.array(z.string().trim().min(1)).min(1, '请选择要导入的模型') })
    .passthrough(),
  'settings.model-candidates.fetch': z
    .object({
      base_url: z.string().trim().optional(),
      provider_id: z.string().trim().optional(),
    })
    .passthrough()
    .refine((value) => Boolean(value.base_url || value.provider_id), {
      message: 'base_url 或 provider_id 至少提供一个',
    }),
}

export const BRIDGED_BODY_SCHEMAS: Record<string, z.ZodTypeAny> = {
  ...GENERATED_BRIDGED_BODY_SCHEMAS,
  ...MANUAL_BRIDGED_BODY_SCHEMAS,
}
