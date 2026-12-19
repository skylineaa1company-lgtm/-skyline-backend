// AdminAuditLog.js — every admin action and every login event, forever.
'use strict';
const mongoose = require('mongoose');

const adminAuditLogSchema = new mongoose.Schema({
  actorId: { type: String, default: '' },
  actorEmail: { type: String, default: '' },
  action: { type: String, required: true, index: true },   // admin_login, admin_login_failed, grant_credits, ban_user, flag_toggle, ...
  targetType: { type: String, default: '' },               // user | transaction | run | flag | system
  targetId: { type: String, default: '' },
  meta: { type: Object, default: {} },
  ip: { type: String, default: '' },
  ua: { type: String, default: '' }
}, { timestamps: true });

adminAuditLogSchema.index({ createdAt: -1 });

module.exports = mongoose.models.AdminAuditLog || mongoose.model('AdminAuditLog', adminAuditLogSchema);
