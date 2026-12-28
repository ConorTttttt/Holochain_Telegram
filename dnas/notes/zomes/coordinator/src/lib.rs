use hdk::prelude::*;
use notes_integrity::*;

/// Tells local clients that this agent has committed a note.
#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "type")]
pub enum Signal {
    NoteCreated { action_hash: ActionHash },
}

#[derive(Serialize, Deserialize, Debug)]
pub struct NoteRef {
    pub action_hash: ActionHash,
    /// Microseconds since the Unix epoch.
    pub timestamp: Timestamp,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct NoteView {
    pub text: String,
    pub author: AgentPubKey,
    /// Microseconds since the Unix epoch.
    pub timestamp: Timestamp,
}

fn all_notes_anchor() -> ExternResult<EntryHash> {
    Path::from("all_notes").path_entry_hash()
}

#[hdk_extern]
pub fn create_note(text: String) -> ExternResult<ActionHash> {
    let action_hash = create_entry(EntryTypes::Note(Note { text }))?;
    create_link(
        all_notes_anchor()?,
        action_hash.clone(),
        LinkTypes::AllNotes,
        (),
    )?;
    Ok(action_hash)
}

/// References to every note, oldest first. Cheap: it doesn't fetch the notes.
#[hdk_extern]
pub fn list_notes(_: ()) -> ExternResult<Vec<NoteRef>> {
    let links = get_links(
        LinkQuery::try_new(all_notes_anchor()?, LinkTypes::AllNotes)?,
        GetStrategy::Network,
    )?;
    let mut notes: Vec<NoteRef> = links
        .into_iter()
        .filter_map(|link| {
            Some(NoteRef {
                timestamp: link.timestamp,
                action_hash: link.target.into_action_hash()?,
            })
        })
        .collect();
    notes.sort_by_key(|note| note.timestamp);
    Ok(notes)
}

/// `None` means the note hasn't reached us yet, so the caller should retry.
#[hdk_extern]
pub fn get_note(action_hash: ActionHash) -> ExternResult<Option<NoteView>> {
    let Some(record) = get(action_hash, GetOptions::network())? else {
        return Ok(None);
    };
    let note: Option<Note> = record
        .entry()
        .to_app_option()
        .map_err(|e| wasm_error!(e))?;
    Ok(note.map(|note| NoteView {
        text: note.text,
        author: record.action().author().clone(),
        timestamp: record.action().timestamp(),
    }))
}

/// Runs only after the note is safely on the source chain.
#[hdk_extern(infallible)]
pub fn post_commit(committed: Vec<SignedActionHashed>) {
    for signed in committed {
        if matches!(signed.action().entry_type(), Some(EntryType::App(_))) {
            let signal = Signal::NoteCreated {
                action_hash: signed.action_address().clone(),
            };
            if let Err(err) = emit_signal(signal) {
                error!("could not emit signal: {err:?}");
            }
        }
    }
}
