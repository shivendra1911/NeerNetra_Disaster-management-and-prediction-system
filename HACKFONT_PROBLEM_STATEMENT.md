# 🌊 NEERNETRA (नीर्नेत्र)
## Problem Statement & Innovation Architecture
**Hackathon:** HackFont · **Track:** Open Innovation · **Team Leader:** Priyanshu
**Domain:** Disaster Resilience, Decentralized Edge Infrastructure & Physics-Informed Early Warning

---

### 1. Title of the Problem
**"The Zero-Infrastructure Void: Autonomous Peer-to-Peer Mesh Telecommunications and Physics-Informed Edge Early Warning for Disasters"**

---

### 2. Context & Background (The Real-World Crisis)
During severe natural catastrophes—such as the 2021 Chamoli Glacial Lake Outburst Flood (GLOF), the 2023 Sikkim flash floods, the 2024 Wayanad landslides, or Category-5 coastal cyclones—the destruction of critical civil infrastructure follows a catastrophic timeline:
1. **Minute 0–3:** Extreme rainfall, seismic tremors, or moraine dam failures trigger sudden landslides or flash floods.
2. **Minute 3–7:** Power grids short-circuit, cellular cell towers (BTS) collapse, and buried fiber-optic backhauls are snapped by shearing soil.
3. **Minute 7+:** The entire disaster zone enters a **total telecommunication blackout**. 

In this "Zero-Infrastructure Void", citizens are cut off from emergency helplines, National Disaster Response Force (NDRF/SDRF) commanders operate blind without ground-truth situational awareness, and trapped victims under building rubble cannot broadcast their GPS coordinates or vital status.

---

### 3. Critical Failure Modes of Existing Solutions
Current disaster management solutions fundamentally fail during severe ground events:
- **Cloud-Dependent Mobile Apps (Aarogya Setu, NDMA SACHET, Red Cross Apps):** Require active 4G/5G/Wi-Fi internet backhaul and Firebase Cloud Messaging (FCM). When towers fall, these apps become completely inert icons on a screen.
- **Satellite Transceivers (Iridium / Garmin InReach):** Prohibitively expensive ($400–$1,500/unit), require unobstructed line-of-sight to the open sky (completely ineffective for citizens trapped inside collapsed structures or beneath dense cloud cover/canopies), and are scarce among the general civilian population.
- **Traditional UHF/VHF Walkie-Talkies:** Analog, fixed-frequency, audio-only, with no identity encryption, zero automated triage telemetry, zero sensor intelligence, and no ability to route digital packets or coordinates across non-line-of-sight terrain.

---

### 4. The NeerNetra Innovation: System Architecture
NeerNetra is an autonomous, decentralized disaster resilience platform that converts **ordinary civilian smartphones into self-assembling, zero-infrastructure emergency sensory nodes**, connected to an **intelligent tactical command dashboard for first responders**.

```
                       ┌─────────────────────────────────────────────────────────┐
                       │          NEERNETRA DUAL-LAYER ARCHITECTURE               │
                       └─────────────────────────────────────────────────────────┘

   ┌──────────────────────────────────────────────────┐      ┌──────────────────────────────────────────────────┐
   │            OFFLINE CITIZEN EDGE MESH             │      │          TACTICAL COMMAND & AI PLATFORM          │
   │      (100% Zero-Tower, Zero-SIM, Zero-Cloud)     │      │         (Operations Center / Edge Gateway)       │
   ├──────────────────────────────────────────────────┤      ├──────────────────────────────────────────────────┤
   │ • Dual-Radio Asymmetric Ad-Hoc Mesh:             │      │ • Physics-Informed Multi-Modal AI Engine:        │
   │   - BLE GATT Discovery & Keepalive Handshake     │      │   - 5D Telemetry (Rainfall, Soil Saturation,     │
   │   - Wi-Fi Direct High-Throughput UDP (Port 8765) │      │     Slope Grade, River Depth, Seismic Mag)       │
   │                                                  │      │   - Zero-Rain GLOF Moraine Breach Trigger        │
   │ • Telecom Lockscreen Override (ConnectionService)│      │                                                  │
   │   - Wakes sleeping/locked phones for SOS calls   │      │ • Tactical Operations Center (Next.js 14):       │
   │                                                  │      │   - Live Citizen Triage & RF Mesh Topology       │
   │ • Push-To-Talk (PTT) Walkie-Talkie Calling       │      │   - Automated High-Ground Shelter Routing        │
   │   - Low-latency AMR audio packet streaming       │      │   - NDRF Asset Dispatching (Helicopter, Boats)   │
   │                                                  │      │                                                  │
   │ • Kinetic Structural Collapse Sentinel:          │      │ • Delay-Tolerant Networking (DTN) Sync:          │
   │   - 3-Phase State Machine (Free-fall > Impact >  │      │   - Epidemic Store-and-Forward packet forwarding │
   │     Stillness) with 60s Inverted Safety Triage   │      │   - Opportunistic gateway sync upon reconnect    │
   └──────────────────────────────────────────────────┘      └──────────────────────────────────────────────────┘
```

#### Key Technical Breakthroughs:
1. **Asymmetric Dual-Radio Hybrid Mesh Routing:**
   Unlike traditional meshes that force single-radio compromises, NeerNetra combines **Bluetooth Low Energy (BLE)** for continuous low-power peer discovery, beaconing, and routing-table handshakes with **local Wi-Fi Direct UDP Multicast** for high-bandwidth telemetry, burst transmissions, and multi-hop data relaying.
2. **Native Telecom Lockscreen Override (`ConnectionService`):**
   Standard VoIP apps cannot ring an offline phone whose screen is turned off or locked without Firebase Cloud Messaging (FCM). NeerNetra engineers a deep Android native `ConnectionService` integration that hooks into the telecom subsystem: incoming local peer distress calls trigger full-screen incoming call UI and audio ringers even when the phone is locked, deep sleeping, or in Airplane mode.
3. **Local Peer-to-Peer Walkie-Talkie (PTT Audio):**
   Real-time voice communication over raw UDP sockets (port 8765) with adaptive AMR audio frame slicing (1100-byte datagrams, 8ms packet pacing), enabling two-way voice communication between separated families and rescue teams without cell service.
4. **Physics-Informed Edge Landslide & Building Collapse Sentinel:**
   An on-device sensor fusion engine monitoring 3-axis MEMS accelerometer and gyroscope registers:
   - Evaluates a deterministic 3-phase kinetic failure: $\text{Free-Fall } (\text{VM} < 0.35g) \rightarrow \text{Impact Spike } (\text{VM} \ge 3.5g) \rightarrow \text{Prolonged Stillness } (|\text{VM} - 1.0g| < 0.08g)$.
   - Employs an inverted 60-second safety triage countdown to eliminate false alarms from dropped devices.
   - Enforces a spatial consensus quorum before escalating community alerts.
5. **Physics-Grounded Zero-Rain GLOF AI Predictor:**
   Glacial Lake Outburst Floods (like Chamoli 2021) occur without rain due to seismic activity or avalanche-induced moraine rupture. NeerNetra's AI model integrates hydrological and seismic variables, triggering critical RED alerts on seismic tremors ($\ge 4.0$) on steep glaciated slopes ($\ge 25^\circ$) even when precipitation is zero.
6. **Delay-Tolerant Networking (DTN) Store-and-Forward Gateway:**
   Packets generated inside the blackout zone hop peer-to-peer across civilians and rescue squads using epidemic gossiping. The instant any single perimeter node touches cellular connectivity or a satellite uplink, the accumulated situational cache flushes to the central Command Web Dashboard.

---

### 5. Target Beneficiaries & Impact
- **Disaster Victims:** Instant zero-cell distress signaling, two-way walkie-talkie communication, and offline vector guidance to high-ground assembly shelters.
- **First Responders (NDRF / SDRF / Paramilitary):** Real-time ground truth victim map, structural collapse triage lists, and peer coordination independent of field base station infrastructure.
- **Disaster Management Authorities (NDMA / SDMA):** Predictive multi-hazard early warning analytics, resource allocation optimization, and post-disaster audit trails.

---

### 6. Alignment with "Open Innovation" Track
NeerNetra is not a theoretical whitepaper; it is a battle-tested, hardware-verified, zero-cost software distribution that solves one of humanity's most severe operational vulnerabilities: **communicating and surviving when all civil technology has failed.**
