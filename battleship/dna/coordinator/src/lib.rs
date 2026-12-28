//! Battleship coordinator zome.
//!
//! Every rule that needs to look at the DHT lives here: whose turn it is,
//! whether a board was already committed, whether a reveal opens its
//! commitment. The integrity zome next door holds only the rules that can be
//! decided from a single op.

pub mod game;
pub mod reveal;
pub mod shot;

pub use game::*;
pub use reveal::*;
pub use shot::*;
