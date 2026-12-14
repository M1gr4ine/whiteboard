export const toolDescription = '当前会话是 Whiteboard 主导人。action 为 read（读取未读）、post（派工/反馈）、askUser（拍板）、edit、retract 或 status。params 是 JSON 对象字符串。read 可传 seqs 或 includeAll；post 示例：{"text":"核对接口","mentions":["@backend"],"waitFor":["backend"]}。按 read 中的 swarmPlan.updatedBySeq 设置 expectedPlanSeq；任务组用 taskId。askUser 传 question、whyAsking、options:[{id,label}]。不要传身份或 runId。';
export const toolInput = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ['read', 'post', 'askUser', 'edit', 'retract', 'status'] },
    params: { type: 'string', description: 'JSON 对象字符串，默认 {}' },
  },
};
