//! Character ids as smash-detect files them (`mr-game-watch`, `r-o-b`) and
//! the fighters' names as the game prints them ("Mr. Game & Watch",
//! "R.O.B.").

/// Every fighter in Super Smash Bros. Ultimate, base game and DLC: (id, name).
/// An id is the name in lower case, "&" as "and", dots dropped, anything else
/// that is not a letter or digit a single dash.
const FIGHTERS: &[(&str, &str)] = &[
    ("mario", "Mario"),
    ("donkey-kong", "Donkey Kong"),
    ("link", "Link"),
    ("samus", "Samus"),
    ("dark-samus", "Dark Samus"),
    ("yoshi", "Yoshi"),
    ("kirby", "Kirby"),
    ("fox", "Fox"),
    ("pikachu", "Pikachu"),
    ("luigi", "Luigi"),
    ("ness", "Ness"),
    ("captain-falcon", "Captain Falcon"),
    ("jigglypuff", "Jigglypuff"),
    ("peach", "Peach"),
    ("daisy", "Daisy"),
    ("bowser", "Bowser"),
    ("ice-climbers", "Ice Climbers"),
    ("sheik", "Sheik"),
    ("zelda", "Zelda"),
    ("dr-mario", "Dr. Mario"),
    ("pichu", "Pichu"),
    ("falco", "Falco"),
    ("marth", "Marth"),
    ("lucina", "Lucina"),
    ("young-link", "Young Link"),
    ("ganondorf", "Ganondorf"),
    ("mewtwo", "Mewtwo"),
    ("roy", "Roy"),
    ("chrom", "Chrom"),
    ("mr-game-watch", "Mr. Game & Watch"),
    ("meta-knight", "Meta Knight"),
    ("pit", "Pit"),
    ("dark-pit", "Dark Pit"),
    ("zero-suit-samus", "Zero Suit Samus"),
    ("wario", "Wario"),
    ("snake", "Snake"),
    ("ike", "Ike"),
    ("pokemon-trainer", "Pokémon Trainer"),
    ("diddy-kong", "Diddy Kong"),
    ("lucas", "Lucas"),
    ("sonic", "Sonic"),
    ("king-dedede", "King Dedede"),
    ("olimar", "Olimar"),
    ("lucario", "Lucario"),
    ("r-o-b", "R.O.B."),
    ("toon-link", "Toon Link"),
    ("wolf", "Wolf"),
    ("villager", "Villager"),
    ("mega-man", "Mega Man"),
    ("wii-fit-trainer", "Wii Fit Trainer"),
    ("rosalina-luma", "Rosalina & Luma"),
    ("little-mac", "Little Mac"),
    ("greninja", "Greninja"),
    ("mii-brawler", "Mii Brawler"),
    ("mii-swordfighter", "Mii Swordfighter"),
    ("mii-gunner", "Mii Gunner"),
    ("palutena", "Palutena"),
    ("pac-man", "Pac-Man"),
    ("robin", "Robin"),
    ("shulk", "Shulk"),
    ("bowser-jr", "Bowser Jr."),
    ("duck-hunt", "Duck Hunt"),
    ("ryu", "Ryu"),
    ("ken", "Ken"),
    ("cloud", "Cloud"),
    ("corrin", "Corrin"),
    ("bayonetta", "Bayonetta"),
    ("inkling", "Inkling"),
    ("ridley", "Ridley"),
    ("simon", "Simon"),
    ("richter", "Richter"),
    ("king-k-rool", "King K. Rool"),
    ("isabelle", "Isabelle"),
    ("incineroar", "Incineroar"),
    ("piranha-plant", "Piranha Plant"),
    ("joker", "Joker"),
    ("hero", "Hero"),
    ("banjo-kazooie", "Banjo & Kazooie"),
    ("terry", "Terry"),
    ("byleth", "Byleth"),
    ("min-min", "Min Min"),
    ("steve", "Steve"),
    ("sephiroth", "Sephiroth"),
    ("pyra-mythra", "Pyra / Mythra"),
    ("kazuya", "Kazuya"),
    ("sora", "Sora"),
];

/// Ids that are one of several forms of a fighter the game lists once.
const ALIASES: &[(&str, &str)] = &[
    // The ids smash-detect used before its slugs followed the Smash module's
    // (D47), so reference pictures cut with the old names still count.
    ("mr-game-and-watch", "mr-game-watch"),
    ("rob", "r-o-b"),
    ("rosalina-and-luma", "rosalina-luma"),
    ("banjo-and-kazooie", "banjo-kazooie"),
    ("squirtle", "pokemon-trainer"),
    ("ivysaur", "pokemon-trainer"),
    ("charizard", "pokemon-trainer"),
    ("pyra", "pyra-mythra"),
    ("mythra", "pyra-mythra"),
];

/// The fighter's name for a character id, or `None` for an id that is not a
/// fighter (a typo in a file name, say).
pub fn name_of(id: &str) -> Option<&'static str> {
    let id = ALIASES.iter().find(|(alias, _)| *alias == id).map_or(id, |(_, to)| to);
    FIGHTERS.iter().find(|(i, _)| *i == id).map(|(_, name)| *name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_name_has_a_unique_id() {
        // The game numbers its fighters up to 89 because it counts Pokémon
        // Trainer's three Pokémon, and Pyra and Mythra, separately; listed
        // as one each, as here, that is 86.
        assert_eq!(FIGHTERS.len(), 86);
        let mut ids: Vec<&str> = FIGHTERS.iter().map(|f| f.0).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), FIGHTERS.len());
        for (_, to) in ALIASES {
            assert!(name_of(to).is_some());
        }
    }

    #[test]
    fn ids_follow_smash_detects_slugs() {
        // The rule in smash-detect's eval::slug, for the names it can spell.
        for (id, name) in FIGHTERS {
            if name.is_ascii() && !name.contains('/') {
                assert_eq!(smash_detect::eval::slug(name), *id);
            }
        }
        assert_eq!(name_of("rob"), Some("R.O.B."));
        assert_eq!(name_of("charizard"), Some("Pokémon Trainer"));
        assert_eq!(name_of("nobody"), None);
    }

    #[test]
    fn every_builtin_portrait_is_a_fighter() {
        let data = crate::refdata::load(None).unwrap();
        for id in crate::refdata::labels(&data).1 {
            assert!(name_of(&id).is_some(), "{id}");
        }
    }
}
