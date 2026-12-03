const demo = import.meta.env.DEV;

export const demoPin: string | null = demo ? "4321" : null;
export const demoPassword = demo ? "tokojojo" : "";
export const demoPinHint = demo
  ? "Hanya untuk demo: PIN awal 4321 · Kata sandi tokojojo"
  : "";
export const demoPinSettingsHint = demo
  ? "Hanya untuk demo: PIN awal 4321. Perubahan berlaku sampai aplikasi dimuat ulang."
  : "";
export const demoDeviceHeading = demo
  ? "Hanya untuk demo · kontrol perangkat"
  : "";
export const demoDeviceNote = demo
  ? "Persetujuan admin disimulasikan untuk demo UI."
  : "";
export const demoOwnerGrant = demo ? "Aktifkan izin demo OWNER" : "";
export const demoOwnerGranted = demo
  ? "Izin demo OWNER aktif. Retur/void sekarang tersedia."
  : "";
export const demoSimulationHeading = demo
  ? "Hanya untuk demo · simulasi status"
  : "";
export const demoPrinterHeading = demo
  ? "Hanya untuk demo · simulasi status printer"
  : "";
export const demoUiHeading = demo ? "Hanya untuk demo UI" : "";
export const demoSimulationStatusHeading = demo ? "Simulasi status" : "";
export const demoConnectionAction = demo ? "Ubah status demo" : "";
