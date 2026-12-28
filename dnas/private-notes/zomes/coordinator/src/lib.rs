use hdk::prelude::*;
use private_notes_integrity::*;

/// Points to an entry without fetching it. Timestamps are microseconds since the Unix epoch.
#[derive(Serialize, Deserialize, Debug)]
pub struct Ref {
    pub action_hash: ActionHash,
    pub timestamp: Timestamp,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct ProfileView {
    pub agent: AgentPubKey,
    pub name: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct MessageView {
    pub from: AgentPubKey,
    pub to: AgentPubKey,
    #[serde(with = "serde_bytes")]
    pub sealed: Vec<u8>,
    pub timestamp: Timestamp,
}

fn profiles_anchor() -> ExternResult<EntryHash> {
    Path::from("profiles").path_entry_hash()
}

fn refs(base: impl Into<AnyLinkableHash>, link_type: LinkTypes) -> ExternResult<Vec<Ref>> {
    let links = get_links(LinkQuery::try_new(base, link_type)?, GetStrategy::Network)?;
    let mut refs: Vec<Ref> = links
        .into_iter()
        .filter_map(|link| {
            Some(Ref {
                timestamp: link.timestamp,
                action_hash: link.target.into_action_hash()?,
            })
        })
        .collect();
    refs.sort_by_key(|r| r.timestamp);
    Ok(refs)
}

/// `None` means the entry hasn't reached us yet, so the caller should retry.
fn fetch<T: TryFrom<SerializedBytes, Error = SerializedBytesError>>(
    hash: ActionHash,
) -> ExternResult<Option<(Record, T)>> {
    let Some(record) = get(hash, GetOptions::network())? else {
        return Ok(None);
    };
    let entry = record.entry().to_app_option::<T>().map_err(|e| wasm_error!(e))?;
    Ok(entry.map(|entry| (record, entry)))
}

/// The newest profile counts, because entries can't be changed.
#[hdk_extern]
pub fn set_profile(name: String) -> ExternResult<ActionHash> {
    let hash = create_entry(EntryTypes::Profile(Profile { name }))?;
    create_link(profiles_anchor()?, hash.clone(), LinkTypes::AllProfiles, ())?;
    Ok(hash)
}

#[hdk_extern]
pub fn list_profiles(_: ()) -> ExternResult<Vec<Ref>> {
    refs(profiles_anchor()?, LinkTypes::AllProfiles)
}

#[hdk_extern]
pub fn get_profile(hash: ActionHash) -> ExternResult<Option<ProfileView>> {
    Ok(fetch::<Profile>(hash)?.map(|(record, profile)| ProfileView {
        agent: record.action().author().clone(),
        name: profile.name,
    }))
}

#[hdk_extern]
pub fn send_message(message: Message) -> ExternResult<ActionHash> {
    let me = agent_info()?.agent_initial_pubkey;
    let to = message.to.clone();
    let hash = create_entry(EntryTypes::Message(message))?;
    create_link(me, hash.clone(), LinkTypes::Sent, ())?;
    create_link(to, hash.clone(), LinkTypes::Inbox, ())?;
    Ok(hash)
}

#[hdk_extern]
pub fn list_inbox(agent: AgentPubKey) -> ExternResult<Vec<Ref>> {
    refs(agent, LinkTypes::Inbox)
}

#[hdk_extern]
pub fn list_sent(agent: AgentPubKey) -> ExternResult<Vec<Ref>> {
    refs(agent, LinkTypes::Sent)
}

#[hdk_extern]
pub fn get_message(hash: ActionHash) -> ExternResult<Option<MessageView>> {
    Ok(fetch::<Message>(hash)?.map(|(record, message)| MessageView {
        from: record.action().author().clone(),
        to: message.to,
        sealed: message.sealed,
        timestamp: record.action().timestamp(),
    }))
}
