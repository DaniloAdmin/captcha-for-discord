export function readCaptchaRoleIds(settings) {
  const multiple = settings.CAPTCHA_ROLE_IDS?.trim();
  const legacy = settings.CAPTCHA_ROLE_ID?.trim();
  const value = multiple || legacy;
  if (!value) return [];

  const roleIds = multiple ? value.split(',').map((id) => id.trim()) : [value];
  if (roleIds.some((id) => !/^\d{17,20}$/.test(id))) {
    throw new Error(multiple
      ? 'В CAPTCHA_ROLE_IDS укажите числовые ID ролей через запятую.'
      : 'В CAPTCHA_ROLE_ID укажите числовой ID роли.');
  }
  return [...new Set(roleIds)];
}
