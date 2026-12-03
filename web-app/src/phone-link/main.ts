import { startPhoneLink } from "./link";

startPhoneLink((line) => console.log(`[pamet-phone-link] ${line}`)).catch((err) => {
  console.error("[pamet-phone-link] fatal:", err);
});
