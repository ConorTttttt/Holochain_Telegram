//! Data types and validation rules. Any change in this file changes the DNA
//! hash, which means a new, separate network.
//!
//! Peers can check who wrote what, but never what a message says: `sealed` is
//! encrypted on the sender's device.
use hdi::prelude::*;

const MAX_NAME_CHARS: usize = 40;
/// A 2,000-character note, plus padding and encryption overhead, fits comfortably.
const MAX_SEALED_BYTES: usize = 10_000;

#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
pub struct Profile {
    pub name: String,
}

#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
pub struct Message {
    pub to: AgentPubKey,
    #[serde(with = "serde_bytes")]
    pub sealed: Vec<u8>,
}

#[hdk_entry_types]
#[unit_enum(UnitEntryTypes)]
pub enum EntryTypes {
    Profile(Profile),
    Message(Message),
}

#[hdk_link_types]
pub enum LinkTypes {
    AllProfiles,
    /// Recipient -> message
    Inbox,
    /// Sender -> message
    Sent,
}

type Check = ExternResult<ValidateCallbackResult>;

fn invalid(reason: &str) -> Check {
    Ok(ValidateCallbackResult::Invalid(reason.into()))
}

fn check_entry(entry: EntryTypes) -> Check {
    match entry {
        EntryTypes::Profile(profile) => {
            let length = profile.name.chars().count();
            if profile.name.trim().is_empty() || length > MAX_NAME_CHARS {
                return invalid("A name must have 1 to 40 characters");
            }
        }
        EntryTypes::Message(message) => {
            if message.sealed.is_empty() || message.sealed.len() > MAX_SEALED_BYTES {
                return invalid("A sealed message must have 1 to 10,000 bytes");
            }
        }
    }
    Ok(ValidateCallbackResult::Valid)
}

/// People can only list their own profile, and only deliver their own messages.
fn check_link(link_type: LinkTypes, action: TypedAction<CreateLinkData>) -> Check {
    let author = action.author().clone();
    let Some(target) = action.target_address.clone().into_action_hash() else {
        return invalid("A link must point to an action");
    };
    let record = must_get_valid_record(target)?;
    if record.action().author() != &author {
        return invalid("A link must point to something its author wrote");
    }
    let base = action.base_address.clone().into_agent_pub_key();
    let entry = record.entry();
    match link_type {
        LinkTypes::AllProfiles => {
            if !matches!(entry.to_app_option::<Profile>(), Ok(Some(_))) {
                return invalid("A profile link must point to a profile");
            }
        }
        LinkTypes::Inbox | LinkTypes::Sent => {
            let Ok(Some(message)) = entry.to_app_option::<Message>() else {
                return invalid("An inbox or sent link must point to a message");
            };
            let owner = match link_type {
                LinkTypes::Inbox => message.to,
                _ => author,
            };
            if base != Some(owner) {
                return invalid("A message link must start from its recipient or sender");
            }
        }
    }
    Ok(ValidateCallbackResult::Valid)
}

#[hdk_extern]
pub fn validate(op: Op) -> ExternResult<ValidateCallbackResult> {
    match op.flattened::<EntryTypes, LinkTypes>()? {
        FlatOp::CreateEntry(OpEntry::CreateEntry { app_entry, .. })
        | FlatOp::CreateRecord(OpRecord::CreateEntry { app_entry, .. }) => check_entry(app_entry),

        FlatOp::Link(OpLink::CreateLink { link_type, action })
        | FlatOp::CreateRecord(OpRecord::CreateLink { link_type, action }) => {
            check_link(link_type, action)
        }

        FlatOp::CreateEntry(OpEntry::UpdateEntry { .. })
        | FlatOp::CreateRecord(
            OpRecord::UpdateEntry { .. } | OpRecord::DeleteEntry { .. } | OpRecord::DeleteLink { .. },
        )
        | FlatOp::Update(OpUpdate::Entry { .. })
        | FlatOp::Delete(_)
        | FlatOp::Link(OpLink::DeleteLink { .. }) => {
            invalid("Profiles and messages can't be changed or deleted")
        }

        _ => Ok(ValidateCallbackResult::Valid),
    }
}
