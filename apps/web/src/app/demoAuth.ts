const demo = import.meta.env.DEV;

export const demoMode = demo;
export const demoPassword = demo ? "tokojojo123" : "";
export const demoAccountLabel = demo ? "Akun demo" : "";
export const demoHideAccountLabel = demo ? "Sembunyikan akun demo" : "";
export const demoRoleHeading = demo ? "Hanya untuk demo · pilih peran" : "";
export const demoPasswordLabel = demo ? "Password demo" : "";
