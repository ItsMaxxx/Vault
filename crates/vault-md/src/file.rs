//! A note's file and its text. Inside Vault every line ends with `\n`; what the file had is kept beside it.

const BOM: &str = "\u{feff}";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TextFile {
    pub text: String,
    pub bom: bool,
    pub crlf: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotANote {
    NotUtf8,
    MixedLineEndings,
}

impl TextFile {
    /// Refuses everything that could not be written back byte for byte.
    pub fn decode(bytes: &[u8]) -> Result<Self, NotANote> {
        let all = std::str::from_utf8(bytes).map_err(|_| NotANote::NotUtf8)?;
        let (bom, body) = match all.strip_prefix(BOM) {
            Some(rest) => (true, rest),
            None => (false, all),
        };
        if !body.contains('\r') {
            return Ok(Self { text: body.to_owned(), bom, crlf: false });
        }
        let file = Self { text: body.replace("\r\n", "\n"), bom, crlf: true };
        if !file.text.contains('\r') && file.encode() == bytes { Ok(file) } else { Err(NotANote::MixedLineEndings) }
    }

    /// A `\r` in the text, which only a faulty device could send, becomes a line break. Otherwise `decode` would refuse our own file.
    pub fn encode(&self) -> Vec<u8> {
        let text = self.text.replace("\r\n", "\n").replace('\r', "\n");
        let mut out = String::with_capacity(self.text.len() + 3);
        if self.bom {
            out.push_str(BOM);
        }
        if self.crlf {
            out.push_str(&text.replace('\n', "\r\n"))
        } else {
            out.push_str(&text)
        }
        out.into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_accepted_file_comes_back_byte_for_byte() {
        for s in ["", "a", "a\n", "a\r\nb\r\n", "\u{feff}a\n", "\u{feff}\r\n", "\u{feff}", "a  \n\tb\n\n", "e\u{301} 😀 \u{2028}"] {
            assert_eq!(TextFile::decode(s.as_bytes()).unwrap().encode(), s.as_bytes(), "{s:?}");
        }
    }

    #[test]
    fn files_that_would_change_are_refused() {
        for s in ["a\r\nb\n", "a\rb", "a\r\r\n", "a\nb\r"] {
            assert_eq!(TextFile::decode(s.as_bytes()), Err(NotANote::MixedLineEndings), "{s:?}");
        }
        for crlf in [false, true] {
            let file = TextFile { text: "a\rb\r\nc\n".into(), bom: false, crlf };
            assert_eq!(TextFile::decode(&file.encode()).unwrap().text, "a\nb\nc\n");
        }
        assert_eq!(TextFile::decode(b"\xff\xfe"), Err(NotANote::NotUtf8));
    }
}
