# nmi-adapter Specification

## Purpose

The NMI adapter's interface: a drive provider whose methods are stubs until the NMI change.

## Requirements

### Requirement: The NMI adapter declares every group, as stubs

`packages/nmi` SHALL export `nmi(options)`, a provider that implements all six groups:
`webhook`, `readState`, `catalog`, `catalogAdmin`, `pricing` and `billing`. Its purchases have
channel `web`. In this change every method SHALL throw an error that says the NMI adapter is not
built yet; the NMI change replaces the stubs without changing the core.

#### Scenario: NMI is a drive provider

- **WHEN** the NMI adapter is registered
- **THEN** its capabilities include `listProducts`, `createProduct`, `updateProduct`,
  `archiveProduct`, `setPrice`, `checkout`, `cancel` and `changeProduct`, and it is a drive
  provider

#### Scenario: NMI stub says it is not built

- **WHEN** any NMI method is called
- **THEN** it throws an error that says the NMI adapter is not built yet
