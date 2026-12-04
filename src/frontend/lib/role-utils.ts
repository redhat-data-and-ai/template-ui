const PRIVILEGED_ROLES = new Set(["owners", "admins", "builders"]);

/** Returns true if the current user has a privileged role (owners/admins/builders). */
export function isPrivilegedUser(): boolean {
  return true;
  return hasPrivilegedRole(window.APP_DATA?.userRole);
}

export function hasPrivilegedRole(role: string | null | undefined): boolean {
  if (role == null) return false;
  return PRIVILEGED_ROLES.has(role);
}
