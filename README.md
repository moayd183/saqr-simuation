# Saqr simulator

Robot soccer simulator on the official MRC field: play against the computer, or online in rooms (1 v 1 or 2 v 2).

- `index.html` – the game (models embedded).
- `server.js` – serves the page and relays online rooms over WebSocket (`/ws`). The room creator's page runs the match and sends its state to the others; empty slots are played by the computer.

Run locally: `npm install && npm start`, then open http://localhost:3000
