import { DeviceIdentity } from "sivkit/peers/identity";

// Both desktop and phone seal setup/signaling messages with this shared label.
export const loadIdentity = () => DeviceIdentity.load("pamet-phone setup messages");
