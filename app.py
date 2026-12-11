import sys
import os
import re
from PyQt6.QtWidgets import QApplication, QWidget, QVBoxLayout, QGridLayout, QPushButton, QLabel, QScrollArea, QFrame, QSizePolicy
from PyQt6.QtCore import Qt, QUrl, pyqtSignal, QTimer # Import QUrl, pyqtSignal, QTimer directly
from PyQt6.QtGui import QDesktopServices # For opening PDFs externally
import subprocess # Non-blocking viewer fallback
import shutil # shutil.which for viewer discovery

# Index pages are parsed once per file version and cached in memory.
CATEGORY_CARD_RE = re.compile(
    r'<a class="card" href="(.*?)/index.html"><b>\[(.*?)\]</b> (\d+) files available\.<span class="desc">(.*?)</span></a>'
)
PDF_CARD_RE = re.compile(r'<a class="card" href="(.*?)"><b>(.*?)</b></a>')

# Define the QSS for the cyberpunk/hacker theme
CYBERPUNK_QSS = """
QWidget {
    background-color: #0d1117; /* Deep dark background */
    color: #00ff00; /* Neon green text */
    font-family: "Hack", "Consolas", "Monaco", monospace; /* Monospace font */
    font-size: 14px;
    selection-background-color: #008800; /* Selection highlight */
    selection-color: #ffffff;
}

QLabel {
    color: #00ff00;
    padding: 5px;
}

QLabel#header_label { /* Specific styling for the header */
    color: #33ff33; /* Brighter neon green */
    font-size: 28px; /* Larger font */
    font-weight: bold;
    text-shadow: 0 0 8px #00ff00, 0 0 15px #00aa00; /* More intense glow */
    margin-bottom: 20px;
    border-bottom: 2px solid #00ff00; /* Underline effect */
    padding-bottom: 10px;
}

/* General button styling */
QPushButton {
    background-color: #1a202c; /* Darker button background */
    border: 2px solid #00ff00; /* Thicker neon green border */
    color: #00ff00; /* Neon green text */
    padding: 12px 20px; /* More padding */
    text-align: center; /* Center text for better button feel */
    margin: 7px 0; /* More margin */
    border-radius: 0px; /* Sharp edges */
    min-height: 35px; /* Taller buttons */
    font-size: 16px; /* Larger font for buttons */
    letter-spacing: 1px; /* Spaced out text */
    max-width: 400px; /* Limit button width */
}

QPushButton:hover {
    background-color: #2c343e; /* Lighter on hover */
    border: 2px solid #33ff33; /* Brighter neon green border on hover */
    color: #33ff33;
    /* No box-shadow, as it's not supported. Rely on border/color change. */
}

QPushButton:pressed {
    background-color: #00ff00; /* Solid neon green when pressed */
    color: #0d1117; /* Dark text when pressed */
    border: 2px solid #00ff00;
}

/* Specific styling for the back button */
QPushButton#back_button {
    max-width: 150px; /* Smaller width for back button */
    text-align: center;
    margin-top: 20px;
}

QScrollArea {
    border: none; /* Remove border from scroll area */
}

QScrollBar:vertical {
    border: 1px solid #008800;
    background: #1a202c;
    width: 12px; /* Wider scrollbar */
    margin: 0px 0px 0px 0px;
}
QScrollBar::handle:vertical {
    background: #00ff00;
    min-height: 30px; /* Taller handle */
    border-radius: 0px; /* Sharp edges */
}
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {
    background: none;
    height: 0px;
    width: 0px;
}
QScrollBar::add-page:vertical, QScrollBar:sub-page:vertical {
    background: none;
}

QFrame#category_card {
    border: 1px solid #00ff00;
    background: #1a202c;
}
QFrame#category_card:hover {
    background: #2c343e;
    border: 1px solid #33ff33;
}
QPushButton#pdf_card_button {
    background-color: #1a202c;
    border: 1px solid #00ff00;
    color: #00ff00;
    padding: 15px;
    text-align: left;
    border-radius: 0px;
    font-size: 1.1em;
}
QPushButton#pdf_card_button:hover {
    background-color: #2c343e;
    border: 1px solid #33ff33;
    color: #33ff33;
}
"""

class CategoryCard(QFrame):
    clicked = pyqtSignal(str) # Signal to emit when card is clicked

    def __init__(self, category_name, file_count, description, category_path, parent=None):
        super().__init__(parent)
        self.setObjectName("category_card")
        self.setFrameShape(QFrame.Shape.StyledPanel)
        self.setFrameShadow(QFrame.Shadow.Raised)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.category_path = category_path
        self.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Expanding) # Make card expand

        layout = QVBoxLayout(self)
        layout.setContentsMargins(15, 15, 15, 15)
        layout.setSpacing(5)

        # Title (Category Name + File Count)
        title_label = QLabel(f"<b>[{category_name}]</b> {file_count} files available.")
        title_label.setStyleSheet("font-size: 1.1em; color: #33ff33;") # Match card b style
        layout.addWidget(title_label)

        # Description
        desc_label = QLabel(description)
        desc_label.setWordWrap(True)
        desc_label.setStyleSheet("font-size: 0.95em; color: #00ff00;") # Match card .desc style
        layout.addWidget(desc_label)

        self.setLayout(layout)

    def mousePressEvent(self, event):
        self.clicked.emit(self.category_path)
        super().mousePressEvent(event)

class DarkSecSurvivalDatabase(QWidget):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("DarkSec Survival Database")
        self.setGeometry(100, 100, 800, 600)

        # Apply the QSS theme
        self.setStyleSheet(CYBERPUNK_QSS)

        self.main_layout = QVBoxLayout()
        self.setLayout(self.main_layout)

        self.current_view = "main_categories"
        self.history = [] # To manage navigation history
        self._match_cache = {} # (kind, path) -> (mtime, regex matches)

        self.init_ui()
        self._load_main_categories()

    def init_ui(self):
        self.header_label = QLabel("<h1>// DarkSec Survival Database <small>— Preserving the code of humanity before the system wipes it clean.</small></h1>")
        self.header_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.main_layout.addWidget(self.header_label)

        self.scroll_area = QScrollArea()
        self.scroll_area.setWidgetResizable(True)
        self.main_layout.addWidget(self.scroll_area)

        self.back_button = QPushButton("← Back")
        self.back_button.clicked.connect(self._go_back)
        self.main_layout.addWidget(self.back_button)
        self.back_button.hide() # Hide initially

        # Determine the base path for resources, handling PyInstaller bundling
        if getattr(sys, 'frozen', False) and hasattr(sys, '_MEIPASS'):
            self.base_path = sys._MEIPASS
        else:
            self.base_path = os.path.dirname(__file__)

    def _clear_content_area(self):
        # Clear existing widgets from the scroll area
        if self.scroll_area.widget():
            self.scroll_area.widget().deleteLater()

    def _cached_matches(self, path, pattern, kind):
        """Return parsed cards, re-reading only when the index file changes."""
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            return []
        key = (kind, path)
        cached = self._match_cache.get(key)
        if cached and cached[0] == mtime:
            return cached[1]
        try:
            with open(path, "r", encoding="utf-8") as handle:
                content = handle.read()
        except OSError:
            return []
        matches = pattern.findall(content)
        self._match_cache[key] = (mtime, matches)
        return matches

    def _load_main_categories(self):
        self._clear_content_area()
        content_widget = QWidget()
        content_layout = QGridLayout(content_widget) # Use QGridLayout
        content_layout.setAlignment(Qt.AlignmentFlag.AlignCenter) # Center the grid itself
        self.scroll_area.setWidget(content_widget)

        main_index_html_path = os.path.join(self.base_path, 'index.html')

        if os.path.exists(main_index_html_path):
            matches = self._cached_matches(main_index_html_path, CATEGORY_CARD_RE, "categories")
            if matches:
                for href_dir, category_name, file_count, description in matches:
                    full_category_path = os.path.join(self.base_path, href_dir)
                    category_card = CategoryCard(category_name, file_count, description, full_category_path)
                    category_card.clicked.connect(lambda path=full_category_path: QTimer.singleShot(0, lambda: self._open_category(path)))
                    row = content_layout.count() // 2
                    col = content_layout.count() % 2
                    content_layout.addWidget(category_card, row, col)
                content_layout.setColumnStretch(0, 1)
                content_layout.setColumnStretch(1, 1)
            else:
                content_layout.addWidget(QLabel("No categories found in main index.html."))
        else:
            content_layout.addWidget(QLabel("Main index.html not found."))

    def _open_category(self, category_path):
        self._clear_content_area()
        self.current_view = "pdf_list"
        self.history.append(self.current_view) # Add to history
        self.back_button.show()

        content_widget = QWidget()
        content_layout = QGridLayout(content_widget) # Use QGridLayout
        content_layout.setAlignment(Qt.AlignmentFlag.AlignCenter) # Center the grid itself
        self.scroll_area.setWidget(content_widget)

        category_index_html_path = os.path.join(category_path, 'index.html')

        if os.path.exists(category_index_html_path):
            matches = self._cached_matches(category_index_html_path, PDF_CARD_RE, "files")
            if matches:
                for href, file_name_html in matches:
                    file_name = file_name_html
                    full_pdf_path = os.path.join(category_path, href)
                    pdf_card_button = QPushButton(f"<b>{file_name}</b>")
                    pdf_card_button.setObjectName("pdf_card_button")
                    pdf_card_button.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Expanding)
                    pdf_card_button.clicked.connect(lambda checked, path=full_pdf_path: self._open_pdf(path))
                    row = content_layout.count() // 2
                    col = content_layout.count() % 2
                    content_layout.addWidget(pdf_card_button, row, col)
                content_layout.setColumnStretch(0, 1)
                content_layout.setColumnStretch(1, 1)
            else:
                content_layout.addWidget(QLabel(f"No PDFs found in {os.path.basename(category_path)}/index.html."))
        else:
            content_layout.addWidget(QLabel(f"Category index.html not found for {os.path.basename(category_path)}."))

    def _open_pdf(self, pdf_path):
        print(f"Attempting to open PDF: {pdf_path}")
        if not os.path.exists(pdf_path):
            print(f"Error: PDF file not found at {pdf_path}")
            return

        # Open the original file directly. Copying every PDF to /tmp was slow,
        # left orphaned files behind, and changed permissions unnecessarily.
        if QDesktopServices.openUrl(QUrl.fromLocalFile(pdf_path)):
            print(f"Opened PDF using the desktop handler: {pdf_path}")
            return

        # Non-blocking fallback for Linux desktops without a URL handler.
        if sys.platform.startswith("linux"):
            for opener in ("xdg-open", "evince", "okular", "zathura", "atril", "qpdfview", "xpdf"):
                executable = shutil.which(opener)
                if not executable:
                    continue
                try:
                    subprocess.Popen(
                        [executable, pdf_path],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
                    print(f"Opened PDF using {opener}: {pdf_path}")
                    return
                except OSError as exc:
                    print(f"Error launching {opener}: {exc}. Trying next.")
        print(f"Error: no application could open PDF {pdf_path}")

    def _go_back(self):
        if self.history:
            self.history.pop() # Remove current view from history
            if not self.history: # If history is empty, go to main categories
                self._load_main_categories()
            else: # Go back to the previous view (e.g., a category list)
                # This part needs more sophisticated history management if there are multiple levels
                # For now, we'll just assume going back from a PDF list goes to main categories
                self._load_main_categories()
        else:
            self._load_main_categories()

if __name__ == "__main__":
    app = QApplication(sys.argv)
    window = DarkSecSurvivalDatabase()
    window.show()
    sys.exit(app.exec())
