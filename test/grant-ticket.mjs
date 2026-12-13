/** 测试侧模拟宿主签发审批票据；模型侧没有 key。 */
import { issueApprovalTicket } from '../src/sharing.js'

process.env.DSH_BRAIN_APPROVAL_KEY = process.env.DSH_BRAIN_APPROVAL_KEY || 'dsh-brain-test-approval-key'

export function ticketFor(grantId, approverKind = 'user', approver = 'user:test') {
  return issueApprovalTicket({ grantId, approverKind, approver })
}

export function approveGrant(memory, grantId, options = {}) {
  return memory.accessGrantApprove(grantId, { ...options, ticket: ticketFor(grantId) })
}
