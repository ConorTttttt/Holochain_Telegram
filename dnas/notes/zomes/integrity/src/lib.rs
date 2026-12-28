//! Data types and validation rules. Any change in this file changes the DNA
//! hash, which means a new, separate network.
use hdi::prelude::*;

pub const MAX_NOTE_CHARS: usize = 1000;

#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
pub struct Note {
    pub text: String,
}

#[hdk_entry_types]
#[unit_enum(UnitEntryTypes)]
pub enum EntryTypes {
    Note(Note),
}

#[hdk_link_types]
pub enum LinkTypes {
    AllNotes,
}

fn validate_note(note: &Note) -> ValidateCallbackResult {
    if note.text.trim().is_empty() {
        return ValidateCallbackResult::Invalid("A note cannot be empty".into());
    }
    if note.text.chars().count() > MAX_NOTE_CHARS {
        return ValidateCallbackResult::Invalid(format!(
            "A note cannot be longer than {MAX_NOTE_CHARS} characters"
        ));
    }
    ValidateCallbackResult::Valid
}

#[hdk_extern]
pub fn validate(op: Op) -> ExternResult<ValidateCallbackResult> {
    Ok(match op.flattened::<EntryTypes, LinkTypes>()? {
        FlatOp::CreateEntry(
            OpEntry::CreateEntry { app_entry, .. } | OpEntry::UpdateEntry { app_entry, .. },
        )
        | FlatOp::CreateRecord(
            OpRecord::CreateEntry { app_entry, .. } | OpRecord::UpdateEntry { app_entry, .. },
        ) => match app_entry {
            EntryTypes::Note(note) => validate_note(&note),
        },
        _ => ValidateCallbackResult::Valid,
    })
}
