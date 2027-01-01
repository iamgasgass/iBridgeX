# Notices

iBridgeX carries no library. Parts of `src/engine/` and `src/phone/` come from
[siboot X](https://github.com/iamgasgass/sibootX), by the same author, which
is built on the works below. Their notices apply to those parts, under the MIT
licence whose text is in [LICENSE](LICENSE).

- **BariStore** (<https://github.com/barismd/BariStore>), MIT, Copyright (c) 2026
  BariStore contributors: the Apple sign-in and developer services, the pairing
  records, the signing, DER, SRP and property lists, on which siboot X's are based.
- **siboot** by FrizzleM (<https://github.com/FrizzleM/siboot>), MIT: the catalog,
  the install and what each app is handed.
- **SideInstaller by FrizzleM** (<https://github.com/FrizzleM/SideInstaller>):
  siboot and siboot X follow how it installs and sets up each app, and its design.
- **isideload** (MIT) and **idevice** (MIT): the shapes of requests and the
  protocols some of these parts were written from.

- **libimobiledevice** and **pymobiledevice3**: the protocol of pairing by a PIN
  (`src/cable/cu.js`) was written from what they document of it; no code of theirs is here.
- **em_proxy** by SideStore (<https://github.com/SideStore/em_proxy>): the loopback's
  idea, its addresses and its public test keys, so one WireGuard tunnel serves every app.

`certs/` holds Apple's public root and intermediate certificates, from
<https://www.apple.com/certificateauthority/>.

The icons in `site/img/` belong to the projects they stand for, and are used
only to tell them apart. iBridgeX downloads each app from its own project and
redistributes none.
