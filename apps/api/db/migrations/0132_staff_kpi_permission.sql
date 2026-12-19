-- Staff KPIs get a permission of their own (staff_kpi:manage) instead of riding on settings:manage, so a role can be
-- given the KPI screens without platform settings. Every role that could open them before keeps that access.
UPDATE platform_roles
   SET permissions = array_append(permissions, 'staff_kpi:manage'), updated_at = now()
 WHERE ('settings:manage' = ANY(permissions) OR key = 'super_admin')
   AND NOT ('staff_kpi:manage' = ANY(permissions));
