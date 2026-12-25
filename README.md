# FLow

> Matrix homeserver and client with additional FLow features and an integrated Discord mirror.

[![Wakatime](https://wakatime.com/badge/github/Wixonic/FLow.svg?style=flat)](https://wakatime.com/badge/github/Wixonic/FLow)
[![Contributors](https://img.shields.io/github/contributors/Wixonic/FLow?color=%2308F&label=Contributors)](https://github.com/Wixonic/FLow/graphs/contributors)
[![License](https://img.shields.io/badge/License-Wixonic%20Non--Commercial%20License-%23555.svg)](https://wixonic.fr/license/by-nc-sa-icons)

## Documentation

- [Overview and quick start](./docs/README.md)
- [Architecture](./docs/architecture.md)
- [Homeserver behavior and compatibility](./docs/homeserver.md)
- [API reference](./docs/api.md)
- [Operations, configuration, and backups](./docs/operations.md)
- [Discord bridge](./docs/discord-bridge.md)
- [Roadmap and open decisions](./docs/roadmap.md)

## Development

FLow requires Node.js 26.13.1 or newer. ImageMagick 7 and ffmpeg are optional media-processing dependencies; see [Requirements](./docs/operations.md#requirements) for details.

```sh
cd src
npm install
npm run dev:homeserver
```

The development Matrix homeserver is available at `http://localhost:3073`.

## License

FLow uses the Wixonic Non-Commercial License. See [LICENSE](./LICENSE) for the full terms.
