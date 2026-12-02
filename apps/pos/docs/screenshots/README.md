# POS UI screenshots

Captured from the POS frontend at exact 1366×768 and 1280×720 viewports with
headless Firefox 160 and Selenium. Theme and text size were set through the
`tokojojo.preferences` localStorage entry.

- `sell-*`: Sell screen across both viewports, light/dark, Normal/Besar.
- `payment-split-*`: split-cash form and its 44px cash input.
- `settings-*`: display/printer settings and the 44px switch row.
- `lock-production-*`: production bundle lock state, with demo login disabled
  and the #8 integration-pending message.

Sell covers the full viewport/theme/text-size matrix. Payment, Settings, and the
production lock are representative captures. These are UI evidence for PR #30 /
issue #26.
