// "Open this page on THAT city": a super admin sees every city's notifications;
// clicking one remembers the notification's city for a few seconds, and the page
// it lands on starts on that city instead of its usual default (Karachi).
// Branch admins always stay on their own city.
let pending = null; // { city, at }
const TTL_MS = 4000;

export function setNavCity(city) {
  pending = city ? { city, at: Date.now() } : null;
}

export function isNavCityFresh() {
  return !!pending && Date.now() - pending.at < TTL_MS;
}

export function navCityFor(user) {
  if (!isNavCityFresh()) return null;
  if (user?.role !== 'super_admin') return null;
  return pending.city;
}
