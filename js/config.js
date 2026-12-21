export const SUPABASE_CONFIG = {
  URL: 'https://ncobbhceczfpxosgszwz.supabase.co',
  ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5jb2JiaGNlY3pmcHhvc2dzend6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTUwMDIwMTMsImV4cCI6MjExMDU3ODAxM30.ubndmziwjFh2hfxCG3PYrGxnnddYnhXwHYPGC_3MSao',
  STORAGE_BUCKET: 'garment-photos',
};

export const WORKSHOP_INFO = {
  NAME: 'BRKH Denim',
  SUBTITLE: 'Reparasi, Vermak & Custom Pakaian',
  ADDRESS: '',
  ADMIN_PHONE: '',
  TICKET_PREFIX: 'BRKH',
};

export const SITE_CONFIG = {
  CANONICAL_ORIGIN: 'https://mendtrack.vercel.app',
  BRAND_NAME: 'BRKH Denim',
  OPERATOR_NAME: 'BRKH Denim',
  // TODO: Confirm active inbox or Hostinger email forwarding for SUPPORT_EMAIL before Google OAuth submission.
  SUPPORT_EMAIL: 'support@brkhdenim.com',
  SUPPORT_WHATSAPP: '',
  LOCATION_LABEL_ID: 'Indonesia (WIB / UTC+7)',
  LOCATION_LABEL_EN: 'Indonesia (WIB / UTC+7)',
  POLICY_EFFECTIVE_DATE_ID: '29 November 2026',
  POLICY_EFFECTIVE_DATE_EN: 'November 29, 2026',
};

export const ORDER_STEPS = [
  {
    key: 'received',
    label: 'Diterima',
    shortLabel: 'Diterima',
    description: 'Order telah diterima dan masuk antrean workshop.',
    icon: 'package-check',
  },
  {
    key: 'in_progress',
    label: 'Proses',
    shortLabel: 'Proses',
    description: 'Sedang dalam proses jahit, reparasi, atau custom.',
    icon: 'scissors',
  },
  {
    key: 'ready',
    label: 'Siap Diambil',
    shortLabel: 'Siap Diambil',
    description: 'Pengerjaan selesai. Silakan ambil di workshop.',
    icon: 'shopping-bag',
  },
  {
    key: 'completed',
    label: 'Selesai',
    shortLabel: 'Selesai',
    description: 'Order telah selesai dan diserahkan ke pelanggan.',
    icon: 'check-circle-2',
  },
];

export const STATUS_META = {
  received: {
    label: 'Diterima',
    badgeClass: 'mt-badge mt-badge-received',
    dotClass: 'mt-badge-dot',
  },
  queued: {
    label: 'Antrean',
    badgeClass: 'mt-badge mt-badge-queued',
    dotClass: 'mt-badge-dot',
  },
  in_progress: {
    label: 'Proses Pengerjaan',
    badgeClass: 'mt-badge mt-badge-in_progress',
    dotClass: 'mt-badge-dot',
  },
  qc: {
    label: 'Quality Check',
    badgeClass: 'mt-badge mt-badge-qc',
    dotClass: 'mt-badge-dot',
  },
  ready: {
    label: 'Siap Diambil',
    badgeClass: 'mt-badge mt-badge-ready',
    dotClass: 'mt-badge-dot',
  },
  completed: {
    label: 'Sudah Diambil',
    badgeClass: 'mt-badge mt-badge-completed',
    dotClass: 'mt-badge-dot',
  },
};

export const PAYMENT_STATUS_META = {
  unpaid: {
    label: 'Belum Lunas',
    badgeClass: 'mt-badge mt-badge-unpaid',
  },
  partial: {
    label: 'DP / Sebagian',
    badgeClass: 'mt-badge mt-badge-partial',
  },
  paid: {
    label: 'Lunas',
    badgeClass: 'mt-badge mt-badge-paid',
  },
};
