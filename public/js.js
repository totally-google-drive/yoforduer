// Escape HTML entities to prevent XSS
function escapeHtml(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// copyLink() is live with the Cubism MC window. The retired fetchMCStatus()
// block stays verbatim below; the live poller added 2026-12-27 is further down.
function copyLink() {
    navigator.clipboard.writeText("yoforduer.org").then(function() {
        var nameEl = document.querySelector('.mc-server-name');
        if (nameEl) {
            var originalText = nameEl.textContent;
            nameEl.textContent = "Copied!";
            nameEl.style.color = "#55aa55";
            setTimeout(function() {
                nameEl.textContent = originalText;
                nameEl.style.color = "#55ff55";
            }, 1500);
        }
    }).catch(function() {
        // Silently fail - clipboard API may be blocked
    });
}

/* Retired /api/mc-status poller, kept verbatim.
async function fetchMCStatus() {
    try {
        const response = await fetch('/api/mc-status');
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();

        const playersText = document.getElementById('mc-players');
        const motdText = document.getElementById('mc-motd');
        const faviconImg = document.getElementById('mc-favicon');
        const playerCountEl = document.getElementById('mc-player-count');

        if (data.online) {
            if (playersText) {
                playersText.textContent = data.players + '/' + data.maxPlayers;
            }
            if (motdText) {
                motdText.innerHTML = data.motd || 'A Minecraft Server';
            }
            if (faviconImg && data.favicon) {
                faviconImg.src = data.favicon;
            }
            if (playerCountEl) {
                if (data.samplePlayers && data.samplePlayers.length > 0) {
                    const playerNames = data.samplePlayers.map(function(p) {
                        return escapeHtml(p.name || 'Unknown');
                    }).join(', ');
                    playerCountEl.title = 'Online: ' + playerNames;
                } else if (data.players > 0) {
                    playerCountEl.title = data.players + ' player(s) online';
                } else {
                    playerCountEl.title = 'No players online';
                }
            }
        } else {
            if (playersText) {
                playersText.textContent = '0/0';
            }
            if (motdText) {
                motdText.textContent = 'Server offline';
            }
            if (playerCountEl) {
                playerCountEl.title = 'Server offline';
            }
        }
    } catch (error) {
        console.error('MC Status error:', error);
    }
}
*/

// Copy the 6-digit Valheim crossplay join code (never an IP address).
// Mirrors the old copyLink feedback: flash "Copied!" for 1.5s, then restore.
function copyJoinCode() {
    var codeEl = document.getElementById('vh-join-code');
    if (!codeEl) return;
    var code = codeEl.textContent.trim();
    if (!/^\d{6}$/.test(code)) return;
    navigator.clipboard.writeText(code).then(function() {
        var originalText = codeEl.textContent;
        codeEl.textContent = 'Copied!';
        codeEl.classList.add('vh-copied');
        setTimeout(function() {
            // Only restore if a status poll hasn't refreshed the code meanwhile
            if (codeEl.textContent === 'Copied!') {
                codeEl.textContent = originalText;
            }
            codeEl.classList.remove('vh-copied');
        }, 1500);
    }).catch(function() {
        // Silently fail - clipboard API may be blocked
    });
}

// Poll the Valheim server status every 30s. Shows ONLY the crossplay
// join code (6 digits, works for Steam + Xbox + Game Pass) - no IP
// address anywhere. When offline, the panel grays out and the last
// join code stays visible, dimmed (the code rotates on every server
// restart, so a stale code while offline is expected).
async function fetchValheimStatus() {
    if (!document.getElementById('vh-panel')) return; // other pages have no Valheim box
    var panel = document.getElementById('vh-panel');
    var nameEl = document.getElementById('vh-name');
    var playersEl = document.getElementById('vh-players');
    var statusEl = document.getElementById('vh-status');
    var codeEl = document.getElementById('vh-join-code');
    try {
        const response = await fetch('/api/valheim-status');
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();
        if (nameEl) nameEl.textContent = data.name || 'Valheim Server';
        if (playersEl) playersEl.textContent = (data.players != null ? String(data.players) : '-');
        if (statusEl) {
            statusEl.textContent = data.online ? 'Online' : 'Offline';
            statusEl.title = data.online ? 'Server online' : 'Server offline';
        }
        if (codeEl) {
            codeEl.textContent = (typeof data.joinCode === 'string' && /^\d{6}$/.test(data.joinCode)) ? data.joinCode : '------';
        }
        panel.classList.toggle('vh-offline', !data.online);
    } catch (error) {
        // Fetch failed: mark offline but keep the last known values
        if (statusEl) {
            statusEl.textContent = 'Offline';
            statusEl.title = 'Server offline';
        }
        panel.classList.add('vh-offline');
        console.error('Valheim status error:', error);
    }
}

// Poll the Minecraft server status every 30s. /api/mc-status pings the
// Cubism server on box (192.168.0.55:25565) server-side. Online shows
// players/max + MOTD (+ server favicon); offline flags the panel red
// with "0/0" / "Server offline".
async function fetchMCStatus() {
    if (!document.getElementById('mc-panel')) return; // other pages have no MC box
    var panel = document.getElementById('mc-panel');
    var playersEl = document.getElementById('mc-players');
    var playerCountEl = document.getElementById('mc-player-count');
    var motdEl = document.getElementById('mc-motd');
    var faviconEl = document.getElementById('mc-favicon');
    try {
        const response = await fetch('/api/mc-status');
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();
        panel.classList.toggle('mc-offline', !data.online);
        if (data.online) {
            if (playersEl) playersEl.textContent = data.players + '/' + data.maxPlayers;
            if (motdEl) motdEl.innerHTML = data.motd || 'A Minecraft Server';
            if (faviconEl && data.favicon) faviconEl.src = data.favicon;
            if (playerCountEl) {
                if (data.samplePlayers && data.samplePlayers.length > 0) {
                    playerCountEl.title = 'Online: ' + data.samplePlayers.map(function(p) {
                        return escapeHtml(p.name || 'Unknown');
                    }).join(', ');
                } else if (data.players > 0) {
                    playerCountEl.title = data.players + ' player(s) online';
                } else {
                    playerCountEl.title = 'No players online';
                }
            }
        } else {
            if (playersEl) playersEl.textContent = '0/0';
            if (motdEl) motdEl.textContent = 'Server offline';
            if (playerCountEl) playerCountEl.title = 'Server offline';
        }
    } catch (error) {
        panel.classList.add('mc-offline');
        if (playersEl) playersEl.textContent = '0/0';
        if (motdEl) motdEl.textContent = 'Server offline';
        if (playerCountEl) playerCountEl.title = 'Server offline';
        console.error('MC status error:', error);
    }
}

// Update current date
function updateDate() {
    const dateEl = document.getElementById('current-date');
    if (dateEl) {
        const now = new Date();
        dateEl.textContent = now.toLocaleDateString('en-US', {
            weekday: 'short',
            month: 'short',
            day: 'numeric'
        });
    }
}

// Wait for DOM to load before running initialization functions
document.addEventListener('DOMContentLoaded', function() {
    updateDate();
    // Minecraft polling retired with the MC window (kept verbatim)
    // fetchMCStatus();
    // setInterval(fetchMCStatus, 30000);
    // Minecraft polling live again (Cubism server on box)
    fetchMCStatus();
    setInterval(fetchMCStatus, 30000);
    fetchValheimStatus();
    setInterval(fetchValheimStatus, 30000);

    // Keyboard support for lightbox (Escape to close)
    document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') {
            var lightbox = document.getElementById('lightbox');
            if (lightbox && lightbox.classList.contains('active')) {
                lightbox.classList.remove('active');
            }
        }
    });
});
