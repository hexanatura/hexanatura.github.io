importScripts(
    "https://www.gstatic.com/firebasejs/8.10.1/firebase-app.js",
    "https://www.gstatic.com/firebasejs/8.10.1/firebase-messaging.js"
);

firebase.initializeApp({
    apiKey: "AIzaSyDuF6bdqprddsE871GuOablXPYqXI_HJxc",
    authDomain: "hexahoney-96aed.firebaseapp.com",
    projectId: "hexahoney-96aed",
    storageBucket: "hexahoney-96aed.firebasestorage.app",
    messagingSenderId: "700458850837",
    appId: "1:700458850837:web:0eb4fca98a5f4acc2d0c1c",
    measurementId: "G-MQGKK9709H"
});

const MANAGER_CACHE = "natura-manager-shell-v4";
const MANAGER_SHELL = [
    "/dashboard.webmanifest",
    "/franchise-pos.html",
    "/franchise-pos.webmanifest",
    "/franchise-pos.js",
    "/natura-manager-icon.svg",
    "/natura-manager-192.png",
    "/natura-manager-512.png",
    "/apple-touch-icon.png"
];

self.addEventListener("install", event => {
    event.waitUntil(
        caches.open(MANAGER_CACHE)
            .then(cache => cache.addAll(MANAGER_SHELL))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener("activate", event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys
                .filter(key => key.startsWith("natura-manager-shell-") && key !== MANAGER_CACHE)
                .map(key => caches.delete(key))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener("fetch", event => {
    if (event.request.method !== "GET") return;
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin ||
        !["/franchise-pos.html", "/franchise-pos.js", "/franchise-pos.webmanifest"].includes(url.pathname)) return;

    event.respondWith(
        fetch(event.request)
            .then(response => {
                if (response.ok) {
                    const copy = response.clone();
                    caches.open(MANAGER_CACHE).then(cache => cache.put(event.request, copy));
                }
                return response;
            })
            .catch(async () => (await caches.match(event.request)) ||
                (await caches.match(url.pathname === "/franchise-pos.html" ? "/franchise-pos.html" :
                    url.pathname === "/franchise-pos.js" ? "/franchise-pos.js" :
                        "/franchise-pos.webmanifest")) || Response.error())
    );
});

const managerMessaging = firebase.messaging();
managerMessaging.setBackgroundMessageHandler(payload => {
    const data = payload.data || {};
    return self.registration.showNotification(data.title || "Natura Manager", {
        body: data.body || "New business activity",
        icon: "/natura-manager-icon.svg",
        badge: "/favicon-32x32.png",
        tag: `${data.pushType || "activity"}-${data.pushId || Date.now()}`,
        data: { url: data.url || "/dashboard.html" }
    });
});

self.addEventListener("notificationclick", event => {
    event.stopImmediatePropagation();
    event.notification.close();
    let target = new URL(event.notification.data?.url || "/dashboard.html", self.location.origin);
    if (target.origin !== self.location.origin) target = new URL("/dashboard.html", self.location.origin);
    event.waitUntil(
        self.clients.matchAll({ type: "window", includeUncontrolled: true })
            .then(async clients => {
                for (const client of clients) {
                    if (new URL(client.url).origin === self.location.origin) {
                        await client.focus();
                        if ("navigate" in client) await client.navigate(target.href);
                        return;
                    }
                }
                return self.clients.openWindow(target.href);
            })
    );
});